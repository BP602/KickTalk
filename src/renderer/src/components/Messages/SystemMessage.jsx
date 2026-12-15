export default function SystemMessage({ children, pending }) {
  return (
    <span className="systemMessage" role={pending === undefined ? undefined : "status"}>
      {children}
      {pending && <span className="systemMessageDots" aria-hidden="true">...</span>}
    </span>
  );
}
