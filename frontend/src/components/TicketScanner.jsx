import { useEffect, useRef, useState } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';

export default function TicketScanner({ onScanSuccess, onScanError, isProcessing }) {
  const [hasCamera, setHasCamera] = useState(true);
  const [cameraError, setCameraError] = useState('');
  const scannerRef = useRef(null);
  
  useEffect(() => {
    // We use the headless Html5Qrcode class instead of Html5QrcodeScanner
    const html5QrCode = new Html5Qrcode("reader");
    scannerRef.current = html5QrCode;

    const startScanner = async () => {
      try {
        // Request cameras. This triggers the native browser permission prompt instantly.
        const devices = await Html5Qrcode.getCameras();
        
        if (devices && devices.length > 0) {
          // Find back camera, or just use the first available one
          const backCamera = devices.find(d => d.label.toLowerCase().includes('back') || d.label.toLowerCase().includes('environment'));
          const cameraId = backCamera ? backCamera.id : devices[0].id;

          // Start the scanner
          await html5QrCode.start(
            cameraId,
            {
              fps: 10, // Lower fps for better mobile performance/battery
              // Responsive QR box so it doesn't crash on small screens
              qrbox: (viewfinderWidth, viewfinderHeight) => {
                const width = Math.min(viewfinderWidth * 0.8, 400);
                return { width: width, height: Math.min(150, viewfinderHeight * 0.4) };
              },
              formatsToSupport: [
                Html5QrcodeSupportedFormats.QR_CODE,
                Html5QrcodeSupportedFormats.CODE_39
              ]
            },
            (decodedText) => {
              if (onScanSuccess) onScanSuccess(decodedText);
            },
            (errorMessage) => {
              // Ignore background scan errors
            }
          );
        } else {
          setHasCamera(false);
          setCameraError("No cameras found on this device.");
        }
      } catch (err) {
        console.error("Camera start error:", err);
        setHasCamera(false);
        setCameraError(`Error: ${err?.message || err || 'Unknown Error'}`);
      }
    };

    startScanner();

    // Cleanup on unmount
    return () => {
      if (scannerRef.current && scannerRef.current.isScanning) {
        scannerRef.current.stop().catch(console.error);
      }
    };
  }, []); // Empty dependency array ensures this only runs once on mount

  // Pause scanning physically when processing a ticket to save battery and prevent double scans
  useEffect(() => {
    if (scannerRef.current && scannerRef.current.isScanning) {
      if (isProcessing) {
        scannerRef.current.pause(true); // true = pause video parsing
      } else {
        scannerRef.current.resume();
      }
    }
  }, [isProcessing]);

  if (!hasCamera) {
    return (
      <div className="card glass" style={{ textAlign: 'center', padding: '3rem' }}>
        <h3 style={{ color: 'var(--error-color)', marginBottom: '1rem' }}>Camera Error</h3>
        <p style={{ color: 'var(--text-secondary)' }}>{cameraError}</p>
        <p style={{ marginTop: '1rem', fontSize: '0.875rem' }}>Please ensure you have granted camera permissions in your browser settings.</p>
      </div>
    );
  }

  return (
    <div className="scanner-container">
      {/* The actual video feed rendered by html5-qrcode */}
      <div id="reader" style={{ width: '100%', border: 'none' }}></div>
      
      {/* Custom target overlay injected over the video */}
      <div className="scanner-overlay">
        <div className="scanner-target"></div>
      </div>
    </div>
  );
}
