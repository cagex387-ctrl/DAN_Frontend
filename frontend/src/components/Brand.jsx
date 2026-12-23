// Day & Night Events wordmark (transparent white lettering - sits on any dark or brand-gradient background).
// AVIF is about half the PNG; a browser that cannot show it takes the PNG instead.
export default function Brand({ className = 'brand-logo' }) {
  return (
    <picture>
      <source srcSet="/brand-logo.avif" type="image/avif" />
      <img className={className} src="/brand-logo.png" alt="Day &amp; Night Events" width="101" height="38" decoding="async" />
    </picture>
  );
}
