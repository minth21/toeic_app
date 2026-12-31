const { spawnSync } = require('node:child_process');
const path = require('node:path');

require('dotenv').config();

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
    console.error('Refusing to run tests: set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');
    process.exit(1);
}

let databaseName;
try {
    const parsedUrl = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(parsedUrl.protocol)) {
        throw new Error('Unsupported database protocol');
    }
    databaseName = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ''));
} catch (error) {
    console.error(`Refusing to run tests: TEST_DATABASE_URL is invalid (${error.message}).`);
    process.exit(1);
}

if (!databaseName.toLowerCase().includes('test')) {
    console.error('Refusing to run tests: the TEST_DATABASE_URL database name must contain "test".');
    process.exit(1);
}

const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'integration-tests-only-secret',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1',
    SMTP_USER: '',
    SMTP_PASS: '',
    TS_NODE_TRANSPILE_ONLY: 'true',
};

const prismaCli = path.join(__dirname, '..', 'node_modules', 'prisma', 'build', 'index.js');
const schemaPath = path.join(__dirname, '..', 'prisma', 'schema.prisma');
const setup = spawnSync(process.execPath, [prismaCli, 'db', 'push', '--schema', schemaPath], {
    env,
    stdio: 'inherit',
});

if (setup.error) {
    console.error('Failed to start Prisma schema setup:', setup.error);
    process.exit(1);
}
if (setup.status !== 0) {
    process.exit(setup.status || 1);
}

const suitePath = path.join(__dirname, '..', 'tests', 'integration', 'authorization.test.js');
const tests = spawnSync(process.execPath, ['--require', 'ts-node/register', '--test', suitePath], {
    env,
    stdio: 'inherit',
});

if (tests.error) {
    console.error('Failed to start integration tests:', tests.error);
    process.exit(1);
}
process.exit(tests.status === null ? 1 : tests.status);
