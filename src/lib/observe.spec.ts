import { observeKeys } from './observe.js';

describe('observeKeys', () => {
  it('gives the keys when both are set', () => {
    expect(
      observeKeys({ OBSERVE_APP_KEY: 'key', OBSERVE_APP_SECRET: 'secret' }),
    ).toEqual({ appKey: 'key', appSecret: 'secret' });
  });

  it.each([
    [{}],
    [{ OBSERVE_APP_KEY: 'key' }],
    [{ OBSERVE_APP_SECRET: 'secret' }],
    [{ OBSERVE_APP_KEY: ' ', OBSERVE_APP_SECRET: 'secret' }],
  ])('is off unless both are set: %j', (env) => {
    expect(observeKeys(env)).toBeNull();
  });
});
