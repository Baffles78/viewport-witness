/** Pinned client distribution used by copyable preview plans. No command is executed here. */
export const CLIENT_VERSION = '0.4.0'
export const CLIENT_RELEASE =
  'https://github.com/Baffles78/viewport-witness/releases/tag/client-v' + CLIENT_VERSION
export const CLIENT_PACKAGE =
  'https://github.com/Baffles78/viewport-witness/releases/download/client-v' +
  CLIENT_VERSION +
  '/viewport-witness-client-' +
  CLIENT_VERSION +
  '.tgz'
export const CLIENT_PREVIEW_COMMAND =
  'npx --yes --package=' + CLIENT_PACKAGE + ' -- viewport-witness'
