import Store from "electron-store";
import { CHAT_REFRESH_STOPS } from "./chatRefresh.js";
import { ROOM_LIMITS, THEME_OPTIONS, TIMESTAMP_FORMATS } from "./constants.js";

const schema = {
  kickId: {
    type: "string",
    default: "",
  },
  general: {
    type: "object",
    properties: {
      alwaysOnTop: {
        type: "boolean",
        default: false,
      },
      wrapChatroomsList: {
        type: "boolean",
        default: false,
      },
      compactChatroomsList: {
        type: "boolean",
        default: false,
      },
      showTabImages: {
        type: "boolean",
        default: true,
      },
      timestampFormat: {
        type: "string",
        enum: TIMESTAMP_FORMATS,
        default: "disabled",
      },
    },
    default: {
      alwaysOnTop: false,
      wrapChatroomsList: false,
      compactChatroomsList: false,
      showTabImages: true,
      timestampFormat: "disabled",
    },
  },
  chatrooms: {
    type: "object",
    properties: {
      showModActions: {
        type: "boolean",
        default: true,
      },
      batchingInterval: {
        type: "number",
        default: 0,
        minimum: 0,
        maximum: 10000,
      },
      batching: {
        type: "boolean",
        default: false,
      },
      refreshMode: {
        enum: [...CHAT_REFRESH_STOPS, "economy", "balanced"],
      },
      showChatPerformance: {
        type: "boolean",
        default: false,
      },
      showInfoBar: {
        type: "boolean",
        default: true,
      },
      linkPreviews: {
        type: "string",
        enum: ["off", "clips", "images", "full"],
        default: "images",
      },
      maxKickRooms: {
        type: "integer",
        minimum: 1,
        maximum: ROOM_LIMITS.kick.max,
        default: ROOM_LIMITS.kick.fallback,
      },
      maxTwitchRooms: {
        type: "integer",
        minimum: 1,
        maximum: ROOM_LIMITS.twitch.max,
        default: ROOM_LIMITS.twitch.fallback,
      },
    },
    default: {
      showModActions: true,
      batchingInterval: 0,
      batching: false,
      showChatPerformance: false,
      showInfoBar: true,
      linkPreviews: "images",
      maxKickRooms: ROOM_LIMITS.kick.fallback,
      maxTwitchRooms: ROOM_LIMITS.twitch.fallback,
    },
  },
  notifications: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        default: true,
      },
      sound: {
        type: "boolean",
        default: true,
      },
      volume: {
        type: "number",
        default: 0.2,
        minimum: 0,
        maximum: 1,
      },
      soundFile: {
        type: "string",
        default: "../resources/sounds/default.wav",
      },
      soundFileName: {
        type: "string",
        default: "default",
      },
      background: {
        type: "boolean",
        default: true,
      },
      backgroundColour: {
        type: "string",
        default: "#000000",
      },
      backgroundRgba: {
        type: "object",
        default: {
          r: 128,
          g: 0,
          b: 0,
          a: 1,
        },
      },
      phrases: {
        type: "array",
        default: [],
      },
    },
    default: {
      enabled: true,
      sound: true,
      volume: 0.2,
      soundFile: "../resources/sounds/default.wav",
      soundFileName: "default",
    },
  },
  twitch: {
    type: "object",
    properties: {
      // Opt-in: loads Twitch chat history from the third-party recent-messages.robotty.de service.
      recentMessages: {
        type: "boolean",
        default: false,
      },
    },
    default: {
      recentMessages: false,
    },
  },
  liveNotifications: {
    type: "object",
    properties: {
      streamers: {
        type: "array",
        items: { type: "string" },
        default: [],
      },
    },
    default: {
      streamers: [],
    },
  },
  moderation: {
    type: "object",
    properties: {
      quickModTools: {
        type: "boolean",
        default: true,
      },
    },
    default: {
      quickModTools: true,
    },
  },
  sevenTV: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        default: true,
      },
      paints: {
        type: "boolean",
        default: true,
      },
      emotes: {
        type: "boolean",
        default: true,
      },
      badges: {
        type: "boolean",
        default: true,
      },
    },
    default: {
      enabled: true,
      paints: true,
      emotes: true,
      badges: true,
    },
  },
  customTheme: {
    type: "object",
    properties: {
      current: {
        type: "string",
        enum: THEME_OPTIONS.map(({ value }) => value),
        default: "default",
      },
      swissTimestampFormat: { type: "string", enum: TIMESTAMP_FORMATS },
      swissShowChatPerformance: { type: "boolean" },
      consoleTimestampFormat: { type: "string", enum: TIMESTAMP_FORMATS },
      liquidGlassTimestampFormat: {
        type: "string",
        enum: TIMESTAMP_FORMATS,
      },
    },
    default: {
      current: "default",
    },
  },
  theme: {
    type: "string",
    enum: ["light", "dark"],
    default: "dark",
  },
  streamlink: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        default: false,
      },
      kickLowLatency: {
        type: "boolean",
        default: true,
      },
      twitchLowLatency: {
        type: "boolean",
        default: true,
      },
      quality: {
        type: "string",
        enum: ["best", "worst", "audio_only", "1080p60", "1080p", "720p60", "720p", "480p", "360p", "160p"],
        default: "best",
      },
      player: {
        type: "string",
        default: "mpv",
      },
      customArgs: {
        type: "string",
        default: "--player-args=\"--cache=no --speed=1.01\"",
      },
    },
    default: {
      enabled: false,
      kickLowLatency: true,
      twitchLowLatency: true,
      quality: "best",
      player: "mpv",
      customArgs: "--player-args=\"--cache=no --speed=1.01\"",
    },
  },
  zoomFactor: {
    type: "number",
    default: 1,
  },
  lastMainWindowState: {
    type: "object",
    properties: {
      x: {
        type: "number",
      },
      y: {
        type: "number",
      },
      width: {
        type: "number",
      },
      height: {
        type: "number",
      },
    },
    default: { x: undefined, y: undefined, width: 480, height: 900 },
  },
};

const store = new Store({
  schema,
});

export default store;
