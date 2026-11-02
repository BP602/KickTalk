// Consent-gated OTLP metric reader. An observable gauge exports only the series its callback observed in the
// current collection, so gauges use delta temporality: a series stops exporting when its value is omitted (GPU
// failure, process exit, opt-out) instead of re-exporting the last value. Counters and histograms keep the
// exporter's configured temporality. The consent check sits at the exporter, so opt-out drops every export.
const createConsentGatedMetricReader = ({
  PeriodicExportingMetricReader,
  AggregationTemporality,
  InstrumentType,
  exporter,
  isConsented,
  exportIntervalMillis,
  exportTimeoutMillis,
}) => {
  const exportMetrics = exporter.export.bind(exporter);
  exporter.export = (metrics, resultCallback) => {
    if (isConsented()) exportMetrics(metrics, resultCallback);
    else resultCallback({ code: 0 }); // ExportResultCode.SUCCESS: dropped by opt-out, not a failure
  };

  const selectConfigured = exporter.selectAggregationTemporality.bind(exporter);
  exporter.selectAggregationTemporality = (instrumentType) => (
    instrumentType === InstrumentType.OBSERVABLE_GAUGE ? AggregationTemporality.DELTA : selectConfigured(instrumentType)
  );

  return new PeriodicExportingMetricReader({ exporter, exportIntervalMillis, exportTimeoutMillis });
};

module.exports = { createConsentGatedMetricReader };
