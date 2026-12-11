// The suffix includes its leading space so views can preserve their exact markup.
function viewIcon(paths, size = 16, suffix = '', strokeWidth = 2) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${suffix}>${paths}</svg>`;
}

if (typeof module !== 'undefined') module.exports = viewIcon;
