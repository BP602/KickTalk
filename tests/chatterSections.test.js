import { describe, expect, it } from 'vitest';
import { chatterSections } from '../src/renderer/src/components/Dialogs/chatterSections';

const chatters = [
  { id: 11, username: 'Lurker_One', identity: { color: '#f00', badges: [] } },
  { id: 21, username: 'plain_viewer', identity: { color: '#0f0', badges: [] } },
];
const stvUsers = [
  { kickId: '11', username: 'lurker_one', displayName: 'Lurker_One' },
  { kickId: '31', username: 'quiet_fan', displayName: 'QuietFan' },
  { kickId: '32', username: 'another_one', displayName: 'another_one' },
];

describe('chatterSections', () => {
  it('lists a 7TV user who chatted in both lists, with their 7TV entry under chatted', () => {
    const sections = chatterSections(chatters, stvUsers);
    expect(sections.chatted).toEqual([
      { chatter: chatters[0], stv: stvUsers[0] },
      { chatter: chatters[1], stv: null },
    ]);
    expect(sections.watching.map(user => user.kickId)).toEqual(['11', '31', '32']);
    expect(sections.chattedTotal).toBe(2);
    expect(sections.watchingTotal).toBe(3);
  });

  it('filters both lists by one case-insensitive query and keeps the unfiltered totals', () => {
    const sections = chatterSections(chatters, stvUsers, ' ONE ');
    expect(sections.chatted.map(row => row.chatter.username)).toEqual(['Lurker_One']);
    expect(sections.watching.map(user => user.username)).toEqual(['lurker_one', 'another_one']);
    expect(sections.chattedTotal).toBe(2);
    expect(sections.watchingTotal).toBe(3);
  });

  it('matches a 7TV user by display name as well as username', () => {
    expect(chatterSections(chatters, stvUsers, 'quietfan').watching.map(user => user.kickId)).toEqual(['31']);
  });
});
