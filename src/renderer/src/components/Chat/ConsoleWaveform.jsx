import { useEffect, useState } from "react";
import { roomRates } from "../../providers/ChatProvider";

const POINTS = 32;
const SAMPLE_MS = 1000;
const WIDTH = 200;
const HEIGHT = 26;
const MID = HEIGHT / 2;

const buildPath = (samples) => {
  const maxRate = Math.max(2, ...samples);
  const step = WIDTH / (samples.length - 1);
  return samples
    .map((value, index) => {
      const x = (index * step).toFixed(1);
      const norm = Math.min(1, value / maxRate);
      // Alternate signed modulation so quiet rooms show a live hairline and active rooms form a sharp oscilloscope trace.
      const sign = index % 2 === 0 ? -1 : 1;
      const idle = Math.sin(index * 0.9) * 1.1;
      const amp = value > 0 ? sign * (2.5 + norm * (MID - 3.5)) : idle;
      const y = (MID + amp).toFixed(1);
      return `${index === 0 ? "M" : "L"}${x},${y}`;
    })
    .join(" ");
};

const ConsoleWaveform = ({ kickId, twitchId }) => {
  const [samples, setSamples] = useState(() => Array(POINTS).fill(0));

  useEffect(() => {
    setSamples(Array(POINTS).fill(0));
    const tick = () => {
      const rate = roomRates.read(kickId, twitchId);
      setSamples((prev) => [...prev.slice(1), rate]);
    };
    tick();
    const timer = setInterval(tick, SAMPLE_MS);
    return () => clearInterval(timer);
  }, [kickId, twitchId]);

  const d = buildPath(samples);

  return (
    <span className="consoleWaveform" aria-hidden="true">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" focusable="false">
        <line x1="0" y1={MID} x2={WIDTH} y2={MID} className="consoleWaveformAxis" />
        <path d={d} className="consoleWaveformLine" />
      </svg>
    </span>
  );
};

export default ConsoleWaveform;
