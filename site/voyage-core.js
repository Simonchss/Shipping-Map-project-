// Voyage engine shared by the browser and the GitHub Action: decodes free-text AIS
// destinations into ports, merges operator-published voyages, and gives distance to go,
// ETAs and great-circle paths. Exposes globalThis.VoyageCore.
(function (root) {
  const R = Math.PI / 180, EARTH_NM = 3440.065;
  const wrapLon = l => ((l + 540) % 360) - 180;
  const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/@+/g, '').trim();

  function distanceNm(a, b) {
    const p1 = a[0] * R, p2 = b[0] * R, dp = p2 - p1, dl = (b[1] - a[1]) * R;
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * EARTH_NM * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const p1 = a[0] * R, p2 = b[0] * R, dl = (b[1] - a[1]) * R;
    return (Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / R + 360) % 360;
  }
  // Point a fraction f of the way along the great circle from a to b.
  function along(a, b, f) {
    const d = distanceNm(a, b) / EARTH_NM;
    if (d < 1e-9 || f <= 0) return [...a];
    if (f >= 1) return [...b];
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const p1 = a[0] * R, l1 = a[1] * R, p2 = b[0] * R, l2 = b[1] * R;
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    return [Math.atan2(z, Math.hypot(x, y)) / R, wrapLon(Math.atan2(y, x) / R)];
  }
  const angleDiff = (x, y) => Math.abs(((x - y + 540) % 360) - 180);

  // ---------- decode AIS destination text ----------
  // Returns { port, code, matches[], how } or null. `pos` = { lat, lon, cog } helps pick among
  // several ports (ferry shuttles like "SESTO-FIMHQ-FITKU") and same-named places ("SAINT LOUIS").
  function decode(text, ports, pos) {
    const raw = norm(text);
    if (!raw) return null;
    // "A > B": the part after the last '>' is where the ship is going ("A <> B" is a round trip, not a direction).
    const t0 = raw.replace(/<>/g, ' ');
    const target = t0.includes('>') ? t0.split('>').filter(s => s.trim()).pop() : t0;
    const found = [];
    const add = (code, how) => { if (ports[code] && !found.some(f => f.code === code)) found.push({ code, how }); };
    // UN/LOCODE, with or without the space: "FR SML", "GFQKR", truncated "DE BRECALA" -> DEBRE
    for (const m of target.matchAll(/([A-Z]{2})\s?([A-Z2-9]{3})/g)) add(m[1] + m[2], 'code');
    // names and short aliases, matched as whole words
    const words = ` ${target.replace(/[^A-Z0-9]+/g, ' ')} `;
    for (const [code, p] of Object.entries(ports)) {
      for (const a of p.aliases || []) if (words.includes(` ${norm(a).replace(/[^A-Z0-9]+/g, ' ')} `)) add(code, 'name');
    }
    if (!found.length) return null;
    let pick = found[found.length - 1];
    if (found.length > 1 && pos?.lat != null) {
      const here = [pos.lat, pos.lon], moving = (pos.sog ?? 0) >= 1;
      let scored = found.map(f => {
        const pp = [ports[f.code].lat, ports[f.code].lon], d = distanceNm(here, pp);
        const ahead = moving && pos.cog != null ? angleDiff(bearing(here, pp), pos.cog) < 70 : true;
        return { f, d, ahead };
      });
      // A ship under way is leaving the port it is in, so look past it; a ship stopped is at (or near) its destination.
      if (moving) scored = scored.filter(s => s.d >= 3);
      scored.sort((x, y) => (y.ahead - x.ahead) || (x.d - y.d));
      if (scored.length) pick = scored[0].f;
    }
    const p = ports[pick.code];
    return { code: pick.code, port: p, matches: found.map(f => f.code), how: pick.how, raw: String(text).trim() };
  }

  // AIS ETA "MM-DD HH:MM UTC" has no year: take the one closest to now.
  function parseAisEta(s, now = Date.now()) {
    const m = /^(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(s || '');
    if (!m || m[1] === '00' || m[2] === '00') return null;
    const y = new Date(now).getUTCFullYear();
    const c = [y - 1, y, y + 1].map(yy => Date.UTC(yy, +m[1] - 1, +m[2], +m[3] % 24, +m[4] % 60));
    return c.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  }

  // Current voyage for a ship: an operator voyage under way wins, else the AIS destination.
  function voyage(ship, pos, { ports, voyages = [] }, now = Date.now()) {
    const mine = voyages.filter(v => v.mmsi === ship.mmsi).map(v => ({ ...v, etdMs: Date.parse(v.etd), etaMs: Date.parse(v.eta) }));
    const active = mine.find(v => v.etdMs <= now && now <= v.etaMs + 3 * 864e5);
    const next = mine.filter(v => v.etdMs > now).sort((a, b) => a.etdMs - b.etdMs)[0] || null;
    let to = null, from = null, source = null, etaMs = null, etaSource = null, raw = pos?.destination || null, how = null;
    if (active && ports[active.to]) {
      to = { code: active.to, ...ports[active.to] }; from = ports[active.from] ? { code: active.from, ...ports[active.from] } : null;
      source = active.source; etaMs = active.etaMs; etaSource = active.source; how = 'schedule';
    } else if (pos?.destination) {
      const d = decode(pos.destination, ports, pos);
      if (d) { to = { code: d.code, ...d.port }; source = 'AIS destination'; how = d.how; }
      const e = parseAisEta(pos.eta, now);
      if (e) { etaMs = e; etaSource = 'AIS'; }
    }
    const out = { to, from, source, how, raw, etaMs, etaSource, active: active || null, next };
    if (to && pos?.lat != null) {
      const here = [pos.lat, pos.lon], dest = [to.lat, to.lon];
      out.distNm = distanceNm(here, dest);
      out.bearing = bearing(here, dest);
      const speed = pos.sog >= 1 ? pos.sog : ship.serviceSpeed || null;
      out.calcEtaMs = speed && out.distNm > 3 ? now + (out.distNm / speed) * 36e5 : null;
      out.arrived = out.distNm < 5;
    }
    return out;
  }

  // Should a ship at sea be dead-reckoned toward its destination rather than along its last course?
  // Only when the destination lies roughly ahead (the straight great circle can cross land otherwise).
  const headingFits = (pos, destPt) => pos.cog == null || angleDiff(bearing([pos.lat, pos.lon], destPt), pos.cog) < 60;

  root.VoyageCore = { decode, voyage, parseAisEta, distanceNm, bearing, along, headingFits, angleDiff };
})(globalThis);
