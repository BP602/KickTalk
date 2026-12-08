import React, { useEffect, useRef, useState } from "react";

// Labels for the fixed categories main accepts (src/main/services/problemReport.cjs).
const symptoms = [
  ["chat_stopped", "Chat stopped updating"],
  ["send_failed", "Messages fail to send"],
  ["media_missing", "Images or emotes missing"],
  ["freeze_crash", "Freeze or crash"],
  ["other", "Something else"],
];

// Works with telemetry off: the report is a local copy. With telemetry on, main also exports
// one report event so the session can be found from the report's trace ID.
const ProblemReport = () => {
  const [symptom, setSymptom] = useState(symptoms[0][0]);
  const [report, setReport] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  const reportInput = useRef(null);
  const selectReport = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!selectReport.current) return;
    selectReport.current = false;
    reportInput.current?.focus();
    reportInput.current?.select();
  }, [report]);

  const createReport = async () => {
    if (busy) return;
    setBusy(true);
    setNotice("Creating report.");
    try {
      const result = await window.telemetry.createProblemReport(symptom);
      if (!mounted.current) return;
      const text = typeof result?.text === "string" ? result.text : "";
      try {
        await navigator.clipboard.writeText(text);
        if (mounted.current) setNotice("Report copied. Paste it into your bug report.");
      } catch {
        selectReport.current = true;
        if (mounted.current) setNotice("Clipboard unavailable. The report is selected; copy it manually.");
      }
      if (mounted.current) setReport(text);
    } catch {
      if (mounted.current) setNotice("The report could not be created.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="telemetryHealth problemReport" aria-label="Report a problem">
      <h5>Report a problem</h5>
      <p>
        Copies a report with this session&apos;s ID and the connection state right now. Paste it into your bug report.
        It contains no account names, messages or channel names. With telemetry on, one report event is also sent so
        the session can be found.
      </p>
      <label htmlFor="problem-report-symptom">What went wrong?</label>
      <select id="problem-report-symptom" value={symptom} onChange={(event) => setSymptom(event.target.value)}>
        {symptoms.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <button type="button" onClick={createReport} disabled={busy} aria-busy={busy}>
        {busy ? "Creating report…" : "Copy problem report"}
      </button>
      {report && <>
        <label htmlFor="problem-report-text">Problem report</label>
        <textarea id="problem-report-text" ref={reportInput} value={report} readOnly rows={10} spellCheck={false} />
      </>}
      <p role="status" aria-live="polite" aria-atomic="true">{notice}</p>
    </section>
  );
};

export default ProblemReport;
