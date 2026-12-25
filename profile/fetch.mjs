// Reads the public GitHub data the cards show and saves it to profile/data/github.json.
// Needs GITHUB_TOKEN. Without one it says so and exits cleanly, and the cards fall
// back to labelled sample data.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const API = 'https://api.github.com/graphql';
const LEVELS = {
    NONE: 0,
    FIRST_QUARTILE: 1,
    SECOND_QUARTILE: 2,
    THIRD_QUARTILE: 3,
    FOURTH_QUARTILE: 4,
};

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

if (!token) {
    console.log(
        'No GITHUB_TOKEN set: nothing fetched. The cards use the last fetched data, or sample data if there is none.',
    );
    process.exit(0);
}

const config = JSON.parse(
    await readFile(path.join(ROOT, 'config.json'), 'utf8'),
);
const login = config.username;

async function query(text, variables = {}) {
    const response = await fetch(API, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'github-profile-cards',
        },
        body: JSON.stringify({ query: text, variables }),
    });
    const body = await response.json().catch(() => ({}));

    if (!response.ok || body.errors) {
        const reason = body.errors
            ? body.errors.map((error) => error.message).join('; ')
            : (body.message ?? response.statusText);
        throw new Error(`GitHub API ${response.status}: ${reason}`);
    }

    return body.data;
}

const PROFILE = `
query ($login: String!) {
    user(login: $login) {
        login
        name
        createdAt
        followers { totalCount }
        pullRequests { totalCount }
        issues { totalCount }
        contributionsCollection {
            contributionCalendar {
                totalContributions
                weeks {
                    contributionDays { date contributionCount contributionLevel }
                }
            }
        }
    }
}`;

const REPOSITORIES = `
query ($login: String!, $cursor: String) {
    user(login: $login) {
        repositories(first: 100, after: $cursor, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes {
                stargazerCount
                languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
                    edges { size node { name } }
                }
            }
        }
    }
}`;

async function fetchRepositories() {
    const languages = new Map();
    let stars = 0;
    let total = 0;
    let cursor = null;

    do {
        const data = await query(REPOSITORIES, { login, cursor });
        const page = data.user.repositories;
        total = page.totalCount;

        for (const repository of page.nodes) {
            stars += repository.stargazerCount;
            for (const edge of repository.languages.edges) {
                languages.set(
                    edge.node.name,
                    (languages.get(edge.node.name) ?? 0) + edge.size,
                );
            }
        }

        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (cursor);

    return {
        stars,
        total,
        languages: [...languages]
            .map(([name, size]) => ({ name, size }))
            .sort((a, b) => b.size - a.size),
    };
}

// The contributions collection covers one year at most, so the all-time commit
// count is the sum over every year since the account was created.
async function fetchCommitTotal(createdAt) {
    const firstYear = new Date(createdAt).getUTCFullYear();
    const lastYear = new Date().getUTCFullYear();
    const years = [];

    for (let year = firstYear; year <= lastYear; year++) {
        years.push(
            `y${year}: contributionsCollection(from: "${year}-01-01T00:00:00Z", to: "${year}-12-31T23:59:59Z") { totalCommitContributions }`,
        );
    }

    const data = await query(
        `query ($login: String!) { user(login: $login) { ${years.join('\n')} } }`,
        { login },
    );

    return Object.values(data.user).reduce(
        (sum, year) => sum + year.totalCommitContributions,
        0,
    );
}

try {
    const { user } = await query(PROFILE, { login });

    if (!user) {
        throw new Error(`GitHub user "${login}" not found`);
    }

    const [repositories, commits] = await Promise.all([
        fetchRepositories(),
        fetchCommitTotal(user.createdAt),
    ]);
    const calendar = user.contributionsCollection.contributionCalendar;

    const result = {
        fetchedAt: new Date().toISOString(),
        user: {
            login: user.login,
            name: user.name,
            followers: user.followers.totalCount,
        },
        stats: {
            commits,
            pullRequests: user.pullRequests.totalCount,
            issues: user.issues.totalCount,
            stars: repositories.stars,
            repositories: repositories.total,
        },
        languages: repositories.languages,
        calendar: {
            total: calendar.totalContributions,
            weeks: calendar.weeks.map((week) =>
                week.contributionDays.map((day) => ({
                    date: day.date,
                    count: day.contributionCount,
                    level: LEVELS[day.contributionLevel] ?? 0,
                })),
            ),
        },
    };

    await mkdir(path.join(ROOT, 'data'), { recursive: true });
    await writeFile(
        path.join(ROOT, 'data', 'github.json'),
        JSON.stringify(result, null, 2) + '\n',
    );
    console.log(
        `Fetched ${login}: ${result.calendar.total} contributions in the last year, ${commits} commits, ${repositories.total} repositories.`,
    );
} catch (error) {
    console.error(`Fetch failed: ${error.message}`);
    process.exit(1);
}
