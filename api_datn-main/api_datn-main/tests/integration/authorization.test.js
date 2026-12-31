const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, test } = require('node:test');

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || process.env.DATABASE_URL !== databaseUrl) {
    throw new Error('Authorization tests must be run through npm test with TEST_DATABASE_URL.');
}

const parsedDatabaseUrl = new URL(databaseUrl);
const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\/+/, ''));
if (!databaseName.toLowerCase().includes('test')) {
    throw new Error('Refusing to run authorization tests against a database without "test" in its name.');
}

const nodemailer = require('nodemailer');
nodemailer.createTransport = () => ({
    verify(callback) {
        callback(null);
    },
    async sendMail() {
        throw new Error('SMTP is disabled in integration tests.');
    },
});

const { createApp } = require('../../src/app');
const PrismaService = require('../../src/config/prisma').default;
const { generateToken } = require('../../src/utils/jwt');
const prisma = require('../../src/config/prisma').prisma;

const roles = ['ADMIN', 'SPECIALIST', 'TEACHER', 'STUDENT'];
const createdUserIds = [];
const tokens = new Map();
let server;
let baseUrl;

before(async () => {
    await PrismaService.connect();

    const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    for (const role of roles) {
        const username = `it-auth-${runId}-${role.toLowerCase()}`;
        const user = await prisma.user.create({
            data: {
                username,
                name: `Integration ${role}`,
                email: `${username}@example.test`,
                role,
            },
        });
        createdUserIds.push(user.id);
        tokens.set(role, generateToken({ userId: user.id, username, role }));
    }

    server = createApp().listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });

    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server) {
        await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
        });
    }

    try {
        if (createdUserIds.length > 0) {
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
    } finally {
        await PrismaService.disconnect();
    }
});

const forbiddenRequests = [
    ['create user is admin-only', 'POST', '/api/users', 'STUDENT'],
    ['list users is admin-only', 'GET', '/api/users', 'SPECIALIST'],
    ['student cannot read another user', 'GET', '/api/users/00000000-0000-4000-8000-000000000001', 'STUDENT'],
    ['update user is admin-only', 'PATCH', '/api/users/00000000-0000-4000-8000-000000000001', 'TEACHER'],
    ['delete user is admin-only', 'DELETE', '/api/users/00000000-0000-4000-8000-000000000001', 'SPECIALIST'],
    ['change user status is admin-only', 'PATCH', '/api/users/00000000-0000-4000-8000-000000000001/status', 'STUDENT'],
    ['student cannot create tests', 'POST', '/api/tests', 'STUDENT'],
    ['teacher cannot update tests', 'PATCH', '/api/tests/00000000-0000-4000-8000-000000000001', 'TEACHER'],
    ['specialist cannot approve tests', 'PATCH', '/api/tests/00000000-0000-4000-8000-000000000001/approve', 'SPECIALIST'],
    ['teacher cannot delete tests', 'DELETE', '/api/tests/00000000-0000-4000-8000-000000000001', 'TEACHER'],
    ['teacher cannot create questions', 'POST', '/api/parts/00000000-0000-4000-8000-000000000001/questions', 'TEACHER'],
    ['specialist cannot approve questions', 'PATCH', '/api/questions/00000000-0000-4000-8000-000000000001/approve', 'SPECIALIST'],
    ['student cannot delete questions', 'DELETE', '/api/questions/00000000-0000-4000-8000-000000000001', 'STUDENT'],
    ['student cannot use staff AI generation', 'POST', '/api/ai/generate-explanation', 'STUDENT'],
    ['student cannot assess roadmaps', 'POST', '/api/ai/assess-roadmap/00000000-0000-4000-8000-000000000001', 'STUDENT'],
    ['teacher cannot approve roadmaps', 'POST', '/api/ai/approve-roadmap/00000000-0000-4000-8000-000000000001', 'TEACHER'],
    ['student cannot create test parts', 'POST', '/api/tests/00000000-0000-4000-8000-000000000001/parts', 'STUDENT'],
    ['specialist cannot approve parts', 'PATCH', '/api/parts/00000000-0000-4000-8000-000000000001/approve', 'SPECIALIST'],
    ['student cannot list complaints', 'GET', '/api/complaints', 'STUDENT'],
    ['teacher cannot submit student feedback', 'POST', '/api/feedbacks', 'TEACHER'],
    ['student cannot resolve feedback', 'PATCH', '/api/feedbacks/00000000-0000-4000-8000-000000000001/resolve', 'STUDENT'],
    ['student cannot create classes', 'POST', '/api/classes', 'STUDENT'],
];

const requestStatus = (method, route, role) => new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${route}`, {
        method,
        agent: false,
        headers: {
            authorization: `Bearer ${tokens.get(role)}`,
        },
    }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body }));
    });

    request.on('error', reject);
    request.end();
});

for (const [description, method, route, role] of forbiddenRequests) {
    test(description, async () => {
        const response = await requestStatus(method, route, role);
        assert.equal(response.status, 403, response.body);
    });
}
