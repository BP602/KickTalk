export const userKickTalkBadges = [
  {
    username: "ftk789",
    badges: [
      {
        type: "Founder",
        title: "Founder",
      },
    ],
  },
  {
    username: "drkness_x",
    badges: [
      {
        type: "Founder",
        title: "Founder",
      },
    ],
  },
  {
    username: "forgettrance",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "physikz",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "receipts",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "prsek",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "dafke",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "sliker",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "dini",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "dn9n",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
      {
        type: "d9",
        title: "d9",
      },
    ],
  },
  {
    username: "hippiehagrid",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "esat",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "potat",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "scorpy",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "onzuuu",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "tyrantglade",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "ravenbtw",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "robotitan",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "melkony",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "jolong",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
  {
    username: "killerfish",
    badges: [
      {
        type: "BetaTester",
        title: "Beta Tester",
      },
    ],
  },
];

export const createKickTalkBadgeMap = (entries) => {
  const map = new Map();
  if (!Array.isArray(entries)) return map;

  entries.forEach((entry) => {
    if (!entry?.username) return;
    map.set(entry.username.toLowerCase(), entry?.badges || []);
  });

  return map;
};

export const getKickTalkBadgesForUsername = (badgeMap, username) => {
  return username ? badgeMap.get(username.toLowerCase()) : undefined;
};
