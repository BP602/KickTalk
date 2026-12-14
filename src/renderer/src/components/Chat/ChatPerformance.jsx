import { useEffect, useState } from "react";

export default function ChatPerformance({ meter }) {
  const [sample, setSample] = useState();
  useEffect(() => {
    setSample(undefined);
    const timer = setInterval(() => setSample(meter.sample()), 1000);
    return () => clearInterval(timer);
  }, [meter]);

  return (
    <div className="chatPerformance" title="In and Mounted: 60-second rolling averages. Skipped and p95 store-to-mount delay: latest sample. Pending: current backlog.">
      {sample ? (
        <>
          <span>In {sample.received} msg/s</span>
          <span>Mounted {sample.mounted}/s</span>
          <span>Pending {sample.pending}</span>
          <span>Skipped {sample.skipped}</span>
          <span>p95 {sample.p95 == null ? "—" : `${sample.p95} ms`}</span>
        </>
      ) : sample === null ? "Chat performance paused" : "Measuring chat…"}
    </div>
  );
}
