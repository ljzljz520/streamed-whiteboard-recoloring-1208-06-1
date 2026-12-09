// Shared Playwright launch options.
//
// On a normal workstation these are unnecessary: playwright resolves its
// bundled browser and the OS provides the shared libraries and CJK fonts.
// In a sandbox without root the libraries/fonts may live outside the default
// search path; set SPRONK_LIBS / SPRONK_FONTS (or CHROME_DEPS_LIBS /
// CJK_FONTS_DIR) to point at them.

import { existsSync } from 'node:fs';

export function launchEnv() {
  const env = { ...process.env };
  for (const key of ['SPRONK_LIBS', 'CHROME_DEPS_LIBS', 'LD_LIBRARY_PATH_EXTRA']) {
    const value = process.env[key];
    if (!value) continue;
    env.LD_LIBRARY_PATH = value + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '');
  }
  for (const key of ['SPRONK_FONTS', 'CJK_FONTS_DIR']) {
    if (process.env[key] && !env.FONTCONFIG_PATH) env.FONTCONFIG_PATH = process.env[key];
  }
  return env;
}

export function launchOptions(extra = {}) {
  return { env: launchEnv(), ...extra };
}

/** True when a directory containing the given filename exists. */
export function hasFile(dir, filename) {
  return dir && existsSync(`${dir}/${filename}`);
}
