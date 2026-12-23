import { useEffect, useState } from 'react';
import { api } from '../lib/api';

// An <img> for a staff-only picture. The API authenticates by the Authorization header alone, which
// a plain <img src> cannot send - so the picture is fetched with the token and shown from an object
// URL. Renders nothing until it has loaded, and nothing at all if it cannot be read.
export default function AuthImage({ src, alt = '', ...rest }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!src) return undefined;
    let live = true;
    let made = null;
    api.download(src)
      .then((blob) => { if (!live) return; made = URL.createObjectURL(blob); setUrl(made); })
      .catch(() => { if (live) setUrl(null); });
    return () => { live = false; if (made) URL.revokeObjectURL(made); setUrl(null); };
  }, [src]);
  return url ? <img src={url} alt={alt} {...rest} /> : null;
}
