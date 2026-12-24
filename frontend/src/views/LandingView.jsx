import { useEffect } from 'react';

export default function LandingView() {
  useEffect(() => {
    const prevTitle = document.title;
    const iconLink = document.querySelector("link[rel~='icon']");
    const prevIcon = iconLink?.getAttribute('href');
    const prevType = iconLink?.getAttribute('type');

    document.title = 'Midnight Blaze';
    if (iconLink) {
      iconLink.setAttribute('type', 'image/svg+xml');
      iconLink.setAttribute('href', '/landing/favicon.svg');
    }

    return () => {
      document.title = prevTitle;
      if (iconLink) {
        if (prevType) iconLink.setAttribute('type', prevType);
        else iconLink.removeAttribute('type');
        if (prevIcon) iconLink.setAttribute('href', prevIcon);
      }
    };
  }, []);

  return (
    <iframe
      src="/landing/index.html"
      title="Midnight Blaze"
      style={{
        display: 'block',
        width: '100vw',
        height: '100dvh',
        border: 'none',
      }}
    />
  );
}
