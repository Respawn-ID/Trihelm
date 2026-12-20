// Inline SVG icon set (24-unit grid, stroke-based, currentColor).
// Hand-authored geometry — no external icon fonts or URLs.

const P = {
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4.5V11h-6.5"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  send: '<path d="M21 3 10.5 13.5"/><path d="M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M15 9V6.2A2.2 2.2 0 0 0 12.8 4H6.2A2.2 2.2 0 0 0 4 6.2v6.6A2.2 2.2 0 0 0 6.2 15H9"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  file: '<path d="M14 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8z"/><path d="M14 3v5h5"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4.8a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 18.8V7.2A1.2 1.2 0 0 1 5.2 6H10"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  alert: '<path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 9.5v4.5"/><path d="M12 17v.01"/>',
  back: '<path d="M15 5.5 8.5 12l6.5 6.5"/>',
  chevron: '<path d="M9.5 6l6 6-6 6"/>',
  branch: '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="7.5" r="2"/><path d="M6.5 7.5v9"/><path d="M17.5 9.5v.5a4 4 0 0 1-4 4h-3a4 4 0 0 0-4 4"/>',
  shield: '<path d="M12 3.2l7.5 2.8v5.6c0 4.4-3.1 8.1-7.5 9.2-4.4-1.1-7.5-4.8-7.5-9.2V6z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  hourglass: '<path d="M7 3.5h10M7 20.5h10"/><path d="M8 3.5c0 4.5 8 4.5 8 8.5s-8 4-8 8.5M16 3.5c0 4.5-8 4.5-8 8.5s8 4 8 8.5"/>',
  layers: '<path d="M12 3.5 3 8l9 4.5L21 8z"/><path d="M3 12.5l9 4.5 9-4.5"/><path d="M3 16.5l9 4.5 9-4.5"/>',
  activity: '<path d="M3 12h4l2.5-6.5 5 13L17 12h4"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2"/>',
  rollback: '<path d="M9 13.5 4.5 9 9 4.5"/><path d="M4.5 9h10a5.5 5.5 0 0 1 0 11H11"/>',
  gauge: '<path d="M4.5 17.5a8.5 8.5 0 1 1 15 0"/><path d="M12 13.5l4-4.5"/>',
  user: '<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5"/>',
  folder: '<path d="M3.5 7.2A2.2 2.2 0 0 1 5.7 5h3.8l2 2.2h6.8a2.2 2.2 0 0 1 2.2 2.2v8.4a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2z"/>',
  flag: '<path d="M5.5 21V4"/><path d="M5.5 4.5h11l-2 4 2 4h-11"/>',
  sparkle: '<path d="M12 3.5l1.9 6.6 6.6 1.9-6.6 1.9-1.9 6.6-1.9-6.6L3.5 12l6.6-1.9z"/>',
  terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/><path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4"/>',
  coin: '<circle cx="12" cy="12" r="8.5"/><path d="M14.8 9.2c-.5-.9-1.6-1.4-2.8-1.4-1.6 0-2.8.8-2.8 2.1 0 2.9 5.8 1.5 5.8 4.3 0 1.3-1.3 2.1-3 2.1-1.3 0-2.4-.6-2.9-1.5M12 6v1.8M12 16.3V18"/>',
  zap: '<path d="M13 3 5 13.5h6L10.5 21 19 10.5h-6z"/>',
  cache: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6"/><path d="M4.5 12v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-6"/>',
};

export function icon(name, cls = "") {
  const body = P[name] || "";
  return `<svg class="ic${cls ? " " + cls : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/**
 * Trihelm emblem — a three-spoke helm: a precise rim, three spokes running past
 * it to handle-nodes (cyan · violet · amber, from the brand mark) and a
 * four-point spark at the hub.
 */
export function emblem({ size = 20, mono = false, cls = "" } = {}) {
  const c1 = mono ? "currentColor" : "#38c6f4";
  const c2 = mono ? "currentColor" : "#a48bfa";
  const c3 = mono ? "currentColor" : "#f8b73e";
  const uid = mono ? "m" : "c";
  return `<svg class="emblem${cls ? " " + cls : ""}" width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" aria-hidden="true">
<defs>
<linearGradient id="th-s1-${uid}" x1="16" y1="16" x2="16" y2="4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c1}" stop-opacity=".35"/><stop offset="1" stop-color="${c1}"/></linearGradient>
<linearGradient id="th-s2-${uid}" x1="16" y1="16" x2="5.6" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c2}" stop-opacity=".35"/><stop offset="1" stop-color="${c2}"/></linearGradient>
<linearGradient id="th-s3-${uid}" x1="16" y1="16" x2="26.4" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c3}" stop-opacity=".35"/><stop offset="1" stop-color="${c3}"/></linearGradient>
</defs>
<circle cx="16" cy="16" r="8.25" stroke="currentColor" stroke-opacity="${mono ? ".5" : ".28"}" stroke-width="1.25"/>
<path d="M16 16V4.6" stroke="url(#th-s1-${uid})" stroke-width="1.9" stroke-linecap="round"/>
<path d="M16 16 6.1 21.7" stroke="url(#th-s2-${uid})" stroke-width="1.9" stroke-linecap="round"/>
<path d="M16 16l9.9 5.7" stroke="url(#th-s3-${uid})" stroke-width="1.9" stroke-linecap="round"/>
<circle cx="16" cy="4" r="2.35" fill="${c1}"/>
<circle cx="5.6" cy="22" r="2.35" fill="${c2}"/>
<circle cx="26.4" cy="22" r="2.35" fill="${c3}"/>
<path d="M16 11.6l1.15 3.25L20.4 16l-3.25 1.15L16 20.4l-1.15-3.25L11.6 16l3.25-1.15z" fill="currentColor"/>
</svg>`;
}
