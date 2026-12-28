import { usePaintStyle } from "./usePaintStyle";

const PaintedName = ({ paint, className, children }) => {
  const { ref, style } = usePaintStyle(paint);
  return <span ref={ref} className={className} style={style}>{children}</span>;
};

export default PaintedName;
