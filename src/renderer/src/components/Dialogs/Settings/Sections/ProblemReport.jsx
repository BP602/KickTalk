import React, { useEffect, useRef, useState } from "react";
import { Button, Dropdown, TextArea } from "@carbon/react";

// Labels for the fixed categories main accepts (src/main/services/problemReport.cjs).
const symptoms = [
  { value: "chat_stopped", label: "Chat stopped updating" },
  { value: "send_failed", label: "Messages fail to send" },
  { value: "media_missing", label: "Images or emotes missing" },
  { value: "freeze_crash", label: "Freeze or crash" },
  { value: "other", label: "Something else" },
];
const symptomToString = (item) => item?.label ?? "";

// Works with telemetry off: the report is a local copy. With telemetry on, main also exports
// one report event so the session can be found from the report's trace ID.
const ProblemReport = () => {
  const [symptom, setSymptom] = useState(symptoms[0]);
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
      const result = await window.telemetry.createProblemReport(symptom.value);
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
    <section className="telemetryPanel problemReport" aria-label="Report a problem">
      <div className="telemetryPanelHeader">
        <h5>Report a problem</h5>
        <p>
          Copies a report with this session&apos;s ID and the connection state right now. Paste it into your bug report.
          It contains no account names, messages or channel names. With telemetry on, one report event is also sent so
          the session can be found.
        </p>
      </div>
      <div className="telemetryPanelRow">
        <span className="telemetryPanelLabel">What went wrong?</span>
        <div className="telemetryPanelControls">
          <Dropdown
            id="problem-report-symptom"
            titleText="What went wrong?"
            label="What went wrong?"
            className="settingsCarbonControl settingsCarbonDropdown problemReportSymptom"
            size="sm"
            hideLabel
            autoAlign
            items={symptoms}
            itemToString={symptomToString}
            selectedItem={symptom}
            onChange={({ selectedItem }) => selectedItem && setSymptom(selectedItem)}
          />
          <Button kind="secondary" size="sm" onClick={createReport} disabled={busy} aria-busy={busy}>
            {busy ? "Creating report…" : "Copy problem report"}
          </Button>
        </div>
      </div>
      {report && (
        <TextArea
          id="problem-report-text"
          labelText="Problem report"
          className="telemetryPanelField"
          ref={reportInput}
          value={report}
          readOnly
          rows={10}
          spellCheck={false}
        />
      )}
      <p className="telemetryPanelNotice" role="status" aria-live="polite" aria-atomic="true">{notice}</p>
    </section>
  );
};

export default ProblemReport;
