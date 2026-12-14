import ImageWithFallback from "../Shared/ImageWithFallback";

const TabAvatar = ({ src, alt, chatroomId, fallback }) => (
  <ImageWithFallback className="profileImage" src={src} alt={alt} assetRole="tab_avatar" chatroomId={chatroomId} fallback={fallback} />
);

export default TabAvatar;
