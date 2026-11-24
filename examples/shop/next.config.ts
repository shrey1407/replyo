import type { NextConfig } from 'next';

const config: NextConfig = {
  // The kit comes from the workspace's built packages (pnpm build:kit), like it would from npm.
  poweredByHeader: false,
  reactStrictMode: true,
  typescript: { tsconfigPath: './tsconfig.json' },
};

export default config;
