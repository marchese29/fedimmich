import { describe, expect, it } from 'vitest';
import { slugify } from 'src/fedimmich/shadow-user.repository.js';

describe(slugify.name, () => {
  it.each([
    ['Bob Smith', 'bob-smith'],
    ['  Bob   Smith  ', 'bob-smith'],
    ["O'Brien, Ann", 'o-brien-ann'],
    ['José Müller', 'jos-m-ller'],
    ['Zoë2', 'zo-2'],
    ['--bob--', 'bob'],
  ])('turns %j into %j', (name, slug) => {
    expect(slugify(name)).toBe(slug);
  });

  it.each(['', ' ', '李小龙', '!!!'])('is empty for %j', (name) => {
    expect(slugify(name)).toBe('');
  });

  it('cuts to 64 characters', () => {
    expect(slugify('a'.repeat(100))).toBe('a'.repeat(64));
  });

  it('drops a hyphen left at the cut', () => {
    expect(slugify(`${'a'.repeat(63)} b`)).toBe('a'.repeat(63));
  });
});
