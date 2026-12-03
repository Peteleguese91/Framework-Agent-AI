import { useEffect, useState } from "react";
import { useMiniKiriStore } from "../state/miniKiriStore";
import { useModelStore } from "../../models/modelStore";
import { useVoiceStore } from "../../voice/voiceStore";

const PORTAL_SIZE = 64;
const PORTAL_HALF = PORTAL_SIZE / 2;

export function MiniKiriScanner() {
  const isActive = useMiniKiriStore((s) => s.isActive);
  const mode = useMiniKiriStore((s) => s.mode);
  const selectionBounds = useMiniKiriStore((s) => s.selectionBounds);
  const generating = useModelStore((s) => s.generating);
  const voiceStatus = useVoiceStore((s) => s.status);
  const isSpeaking = generating || voiceStatus === "speaking";
  const [viewport, setViewport] = useState({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 720,
  });

  useEffect(() => {
    const onResize = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!isActive) return null;

  const isScanning = mode === "scanning" && selectionBounds !== null;

  const idleX = Math.max(24, Math.min(viewport.width - 390, viewport.width * 0.64));
  const idleY = Math.max(72, viewport.height - 118);

  let portalX = idleX;
  let portalY = idleY;
  let beamTargetX = idleX;

  if (isScanning && selectionBounds) {
    const preferredRight = selectionBounds.left + selectionBounds.width + 44;
    const fitsRight = preferredRight + PORTAL_SIZE + 24 <= viewport.width;
    if (fitsRight) {
      portalX = preferredRight;
      beamTargetX = selectionBounds.left + selectionBounds.width;
    } else {
      portalX = Math.max(16, selectionBounds.left - PORTAL_SIZE - 44);
      beamTargetX = selectionBounds.left;
    }
    const centerY = selectionBounds.top + selectionBounds.height / 2 - PORTAL_HALF;
    portalY = Math.max(52, Math.min(centerY, viewport.height - PORTAL_SIZE - 32));
  }

  const portalCenterX = portalX + PORTAL_HALF;
  const portalCenterY = portalY + PORTAL_HALF;
  const boxWidth = selectionBounds ? Math.max(selectionBounds.width, 120) : 0;

  return (
    <div className="mini-kiri-scanner-layer" aria-hidden="true">
      {isScanning && selectionBounds ? (
        <svg
          className="mini-kiri-beam-svg"
          width={viewport.width}
          height={viewport.height}
          viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        >
          <defs>
            <linearGradient
              id="mini-kiri-beam-grad"
              x1={portalCenterX}
              y1={portalCenterY}
              x2={beamTargetX}
              y2={selectionBounds.top + selectionBounds.height / 2}
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#ffd27d" stopOpacity="0.58" />
              <stop offset="40%" stopColor="#ffb347" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#ff8c00" stopOpacity="0.04" />
            </linearGradient>

            <linearGradient
              id="mini-kiri-beam-core"
              x1={portalCenterX}
              y1={portalCenterY}
              x2={beamTargetX}
              y2={selectionBounds.top + selectionBounds.height / 2}
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#fff3d1" stopOpacity="0.7" />
              <stop offset="60%" stopColor="#ffb347" stopOpacity="0.18" />
              <stop offset="100%" stopColor="#ff8c00" stopOpacity="0" />
            </linearGradient>

            <pattern id="mini-kiri-holo-grid" width="6" height="6" patternUnits="userSpaceOnUse">
              <line x1="0" y1="0" x2="6" y2="0" stroke="#ffd27d" strokeWidth="0.6" strokeOpacity="0.22" />
            </pattern>

            <filter id="mini-kiri-bloom" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="2.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Soft holographic light cone */}
          <polygon
            points={`${portalCenterX},${portalCenterY - 9} ${beamTargetX},${selectionBounds.top - 2} ${beamTargetX},${selectionBounds.top + selectionBounds.height + 2} ${portalCenterX},${portalCenterY + 9}`}
            fill="url(#mini-kiri-beam-grad)"
          />

          {/* Inner high-energy core ray */}
          <polygon
            points={`${portalCenterX},${portalCenterY - 2.5} ${beamTargetX},${selectionBounds.top + selectionBounds.height * 0.25} ${beamTargetX},${selectionBounds.top + selectionBounds.height * 0.75} ${portalCenterX},${portalCenterY + 2.5}`}
            fill="url(#mini-kiri-beam-core)"
          />
        </svg>
      ) : null}

      <div
        className={`mini-kiri-portal${isScanning ? " is-scanning" : " is-idle"}${isSpeaking ? " is-speaking" : ""}`}
        style={{
          transform: `translate3d(${Math.round(portalX)}px, ${Math.round(portalY)}px, 0)`,
        }}
      >
        {isSpeaking ? (
          <span className="mini-kiri-balloon" aria-hidden="true">
            <i />
            <i />
          </span>
        ) : null}
        <div className="mini-kiri-portal-float">
          <svg width={PORTAL_SIZE} height={PORTAL_SIZE} viewBox="0 0 64 64" fill="none">
            <defs>
              <radialGradient id="mini-kiri-core-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#fff4d4" stopOpacity="1" />
                <stop offset="35%" stopColor="#ffb347" stopOpacity="0.75" />
                <stop offset="70%" stopColor="#ff8c00" stopOpacity="0.25" />
                <stop offset="100%" stopColor="#ff8c00" stopOpacity="0" />
              </radialGradient>
              <pattern id="mini-kiri-lens-scanlines" width="4" height="3" patternUnits="userSpaceOnUse">
                <line x1="0" y1="0" x2="4" y2="0" stroke="#ffd27d" strokeWidth="0.6" strokeOpacity="0.25" />
              </pattern>
            </defs>

            {/* Ambient holographic aura */}
            <circle cx="32" cy="32" r="29" fill="url(#mini-kiri-core-glow)" opacity="0.45" />

            {/* Outer HUD ring */}
            <g className="mini-kiri-ring-outer">
              <circle
                cx="32"
                cy="32"
                r="27"
                stroke="#ffb347"
                strokeWidth="1.2"
                strokeDasharray="12 5 3 5 8 5"
                strokeLinecap="round"
                strokeOpacity="0.9"
              />
              <circle cx="32" cy="5" r="1.8" fill="#fff4d4" />
              <circle cx="32" cy="59" r="1.8" fill="#ff8c00" />
            </g>

            {/* Middle counter-rotating ring */}
            <g className="mini-kiri-ring-mid">
              <circle
                cx="32"
                cy="32"
                r="21"
                stroke="#ff8c00"
                strokeWidth="1.5"
                strokeDasharray="18 8 4 8"
                strokeLinecap="round"
              />
              <circle cx="11" cy="32" r="1.3" fill="#ffd27d" />
              <circle cx="53" cy="32" r="1.3" fill="#ffd27d" />
            </g>

            {/* Inner fast ring */}
            <g className="mini-kiri-ring-inner">
              <circle
                cx="32"
                cy="32"
                r="14"
                stroke="#ffd27d"
                strokeWidth="1.2"
                strokeDasharray="5 3 2 3"
                strokeLinecap="round"
              />
            </g>

            {/* Holographic lens & scanlines */}
            <circle cx="32" cy="32" r="10" fill="#1a1105" fillOpacity="0.88" stroke="#ffb347" strokeWidth="1.3" />
            <circle cx="32" cy="32" r="9.2" fill="url(#mini-kiri-lens-scanlines)" />

            {/* Pulsing energy core */}
            <circle cx="32" cy="32" r="4.5" fill="#ffb347" className="mini-kiri-core-pulse" />
            <circle cx="32" cy="32" r="2" fill="#fff8e6" />
          </svg>
        </div>
      </div>
    </div>
  );
}
