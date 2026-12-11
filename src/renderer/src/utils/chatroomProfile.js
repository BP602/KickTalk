// Saved chatrooms keep the channel payload from the moment the channel was added. Streamers change
// avatars, which retires the old CDN URL, so take the current one from each fresh channel fetch.
export const withRefreshedProfilePic = (streamerData, channelInfo) => {
  const profilePic = channelInfo?.user?.profile_pic;
  if (typeof profilePic !== "string" || !profilePic || profilePic === streamerData?.user?.profile_pic) {
    return streamerData;
  }
  return { ...streamerData, user: { ...streamerData?.user, profile_pic: profilePic } };
};

// Kick channel URLs use the slug, not the display username. Usernames allow only letters, digits and `_`,
// and the slug is the lowercase username with `_` replaced by `-` (`MF_G00N` -> `mf-g00n`).
export const kickChannelSlug = (user) => user?.slug || user?.username?.toLowerCase().replaceAll("_", "-") || null;
