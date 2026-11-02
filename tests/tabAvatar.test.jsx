// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import TabAvatar from '../src/renderer/src/components/Navbar/TabAvatar';
import { withRefreshedProfilePic } from '../src/renderer/src/utils/chatroomProfile';

afterEach(cleanup);

const dead = 'https://fixture.invalid/avatar-old.webp';
const live = 'https://fixture.invalid/avatar-new.webp';

it('removes a tab avatar whose URL fails to load instead of leaving a broken image', () => {
  render(<TabAvatar src={dead} alt="fixture profile" />);
  fireEvent.error(screen.getByAltText('fixture profile'));
  expect(screen.queryByAltText('fixture profile')).toBeNull();
});

it('tries again when the avatar URL is refreshed after a failure', () => {
  const { rerender } = render(<TabAvatar src={dead} alt="fixture profile" />);
  fireEvent.error(screen.getByAltText('fixture profile'));
  rerender(<TabAvatar src={live} alt="fixture profile" />);
  expect(screen.getByAltText('fixture profile').getAttribute('src')).toBe(live);
});

it('keeps a failed avatar hidden across re-renders with the same URL', () => {
  const { rerender } = render(<TabAvatar src={dead} alt="fixture profile" />);
  fireEvent.error(screen.getByAltText('fixture profile'));
  rerender(<TabAvatar src={dead} alt="fixture profile" />);
  expect(screen.queryByAltText('fixture profile')).toBeNull();
});

it('replaces a stale saved profile picture with the current channel value and keeps other fields', () => {
  const saved = { id: 1, user_id: 9, user: { username: 'fixture', profile_pic: dead }, livestream: null };
  const refreshed = withRefreshedProfilePic(saved, { user: { profile_pic: live } });
  expect(refreshed).toEqual({ ...saved, user: { username: 'fixture', profile_pic: live } });
  expect(saved.user.profile_pic).toBe(dead);
});

it('leaves saved data untouched when the channel payload carries no usable picture', () => {
  const saved = { user: { username: 'fixture', profile_pic: dead } };
  expect(withRefreshedProfilePic(saved, { user: { profile_pic: null } })).toBe(saved);
  expect(withRefreshedProfilePic(saved, { user: {} })).toBe(saved);
  expect(withRefreshedProfilePic(saved, undefined)).toBe(saved);
  expect(withRefreshedProfilePic(saved, { user: { profile_pic: dead } })).toBe(saved);
});
