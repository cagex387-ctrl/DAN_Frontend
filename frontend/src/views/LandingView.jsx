import { useEffect } from 'react';

export default function LandingView() {
  useEffect(() => {
    const prevTitle = document.title;
    document.title = 'Midnight Blaze';

    return () => {
      document.title = prevTitle;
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
