import ImageWithFallback from "../Shared/ImageWithFallback";

const TabAvatar = ({ src, alt, chatroomId }) => (
  <ImageWithFallback className="profileImage" src={src} alt={alt} assetRole="tab_avatar" chatroomId={chatroomId} />
);

export default TabAvatar;
