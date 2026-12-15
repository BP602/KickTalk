export default function SystemMessage({ children, refreshing }) {
  return (
    <span className="systemMessage" role={refreshing === undefined ? undefined : "status"}>
      {children}
      {refreshing && <span className="emoteRefreshDots" aria-hidden="true">...</span>}
    </span>
  );
}
