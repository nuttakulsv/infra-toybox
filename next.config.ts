import type { NextConfig } from 'next';

const config: NextConfig = {
  // small self-contained server for the Docker image. Only there: the Cloudflare build (vinext)
  // reads this file too and would try to emit a Node server next to the Worker.
  output: process.env.NEXT_STANDALONE === '1' ? 'standalone' : undefined,
};

export default config;
