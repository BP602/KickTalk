import ImageWithFallback from "../Shared/ImageWithFallback";

// Native lazy loading keeps off-screen tabs (a long strip only shows a few) from fetching until they scroll
// into view; the fixed 20/24px CSS box means a late load does not shift the strip. Async decoding keeps a
// decode from stalling the strip's scroll. Failure still falls back through ImageWithFallback.
const TabAvatar = ({ src, alt, chatroomId, fallback }) => (
  <ImageWithFallback className="profileImage" src={src} alt={alt} assetRole="tab_avatar" chatroomId={chatroomId} fallback={fallback} loading="lazy" decoding="async" fetchpriority="low" />
);

export default TabAvatar;
