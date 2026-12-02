# Tech Stack

## Languages and runtime
- TypeScript/JavaScript (ES modules)
- React JSX/TSX
- Node.js runtime; package scripts use the Node test runner and npm
- Prisma schema DSL
- PostgreSQL 17 in the foundation Compose service
- Redis 8 in the foundation Compose service

## Frontend
- React `^18.3.1`
- React DOM `^18.3.1`
- React Router DOM `^7.18.6`
- Vite `^6.0.5`
- TypeScript `~5.6.2`
- Tailwind CSS `^3.4.16`
- PostCSS `^8.4.49`
- Autoprefixer `^10.4.20`
- GSAP `^3.15.1` and `@gsap/react` `^2.1.2`
- Motion `^14.14.0`
- AOS `^2.3.4`
- Lucide React `^0.468.0`
- Fontsource Manrope `^5.3.0`
- Paper Design Shaders `^0.0.82`

## Backend
- Express `^5.2.1`
- Helmet `^8.3.0`
- Express Rate Limit `^8.7.0`
- Rate Limit Redis `6.0.2`
- Redis client `^6.4.0`
- Zod `^4.6.7`
- Nodemailer `^10.6.1`
- Node types `^22.20.5`
- Express types `^5.0.6`
- Nodemailer types `^8.0.2`

## Data and external services
- Prisma `^7.10.1`
- Prisma Client `^7.10.1`
- PostgreSQL adapter `@prisma/adapter-pg` `^7.10.1`
- PostgreSQL driver `pg` `^8.23.1`
- Firebase App `0.16.7`
- Firebase Auth `1.13.11`
- Firebase Analytics `0.10.26`
- Firebase Admin `^14.5.1`
- Country/state/city data `@countrystatecity/countries` `^3.0.1`
- Postal-code data `@countrystatecity/postalcodes` `^3.0.1`
- Sharp `^0.35.5`

## Build and tooling
- npm scripts and package lock file
- Vite build plus `tsc -b`
- Separate API TypeScript build through `server/tsconfig.json`
- Node built-in test runner
- Prisma generate, validate, and migrate-deploy scripts
- PowerShell script for local Firebase startup
- Docker Compose foundation services for PostgreSQL and Redis
