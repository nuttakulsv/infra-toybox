import type { NextConfig } from 'next';

// Two editions from one codebase:
// - web (the default): a static export into out/. No server and no database, so it runs on any static
//   host; share links carry the design in the URL hash.
// - fullstack (EDITION=fullstack): the Next server with the API routes and Postgres: short share links and a
//   health check that covers the database. NEXT_STANDALONE=1 makes the small server the Docker image runs
//   (only there: the Cloudflare build, vinext, reads this file too and would emit a Node server).
const fullstack = process.env.EDITION === 'fullstack';

const config: NextConfig = {
  output: !fullstack ? 'export' : process.env.NEXT_STANDALONE === '1' ? 'standalone' : undefined,
  // the API routes are the only .ts files under src/app, so the web edition simply leaves them out
  pageExtensions: fullstack ? ['tsx', 'ts'] : ['tsx'],
  env: { NEXT_PUBLIC_EDITION: fullstack ? 'fullstack' : 'web' },
};

export default config;
