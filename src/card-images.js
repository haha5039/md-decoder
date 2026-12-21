import placeholder from './assets/card-placeholder.svg';

// Card art is remote and optional. Keep the name, stats and layout usable if
// the catalog has no image or the CDN is temporarily unavailable.
document.addEventListener('error', event => {
  const image = event.target;
  if (image instanceof HTMLImageElement && image.getAttribute('src') !== placeholder) {
    image.src = placeholder;
  }
}, true);
