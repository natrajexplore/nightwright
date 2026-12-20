/**
 * The fake GitHub REST API (api.github.com): the routes the github server's 26
 * tools call, with replies shaped like GitHub's, so its zod schemas accept the
 * ok replies and only the odd ones are odd.
 */
import { largeBase64, listReplies, objectReplies, route, type ApiProfile, type Json } from '../api.ts';

const API = 'https://api.github.com';
const WEB = 'https://github.com';
const OWNER = 'octo-org';
const REPO = 'widgets';
const REPO_API = `${API}/repos/${OWNER}/${REPO}`;
const WHEN = '2026-12-01T09:00:00Z';
const SHA = '6dcb09b5b57875f334f61aebed695e2e4193db5e';
const TREE_SHA = '9fb037999f264ba9a7fc6274d15fa3ae2ab98312';
const DOCS = 'https://docs.github.com/rest';

function user(n: number): Record<string, Json> {
  const login = `octocat${String(n)}`;
  return { login, id: n, node_id: `U_${String(n)}`, avatar_url: `${WEB}/images/${login}.png`, url: `${API}/users/${login}`, html_url: `${WEB}/${login}`, type: 'User' };
}

function repository(n: number): Record<string, Json> {
  const name = n === 1 ? REPO : `${REPO}-${String(n)}`;
  return {
    id: 1000 + n,
    node_id: `R_${String(n)}`,
    name,
    full_name: `${OWNER}/${name}`,
    private: false,
    owner: user(1),
    html_url: `${WEB}/${OWNER}/${name}`,
    description: 'Widgets for every occasion',
    fork: false,
    url: `${API}/repos/${OWNER}/${name}`,
    created_at: WHEN,
    updated_at: WHEN,
    pushed_at: WHEN,
    git_url: `git://github.com/${OWNER}/${name}.git`,
    ssh_url: `git@github.com:${OWNER}/${name}.git`,
    clone_url: `${WEB}/${OWNER}/${name}.git`,
    default_branch: 'main',
  };
}

function reference(name: string): Record<string, Json> {
  return { ref: `refs/heads/${name}`, node_id: 'REF_1', url: `${REPO_API}/git/refs/heads/${name}`, object: { sha: SHA, type: 'commit', url: `${REPO_API}/git/commits/${SHA}` } };
}

function fileContent(path: string, content: string): Record<string, Json> {
  return {
    name: path.split('/').at(-1) ?? path,
    path,
    sha: '3d21ec53a331a6f037a91c368710b99387d012c1',
    size: content.length,
    url: `${REPO_API}/contents/${path}?ref=main`,
    html_url: `${WEB}/${OWNER}/${REPO}/blob/main/${path}`,
    git_url: `${REPO_API}/git/blobs/3d21ec53a331a6f037a91c368710b99387d012c1`,
    download_url: `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/${path}`,
    type: 'file',
    content,
    encoding: 'base64',
    _links: { self: `${REPO_API}/contents/${path}?ref=main`, git: `${REPO_API}/git/blobs/3d21ec53`, html: `${WEB}/${OWNER}/${REPO}/blob/main/${path}` },
  };
}

function label(n: number): Record<string, Json> {
  return { id: 200 + n, node_id: `L_${String(n)}`, url: `${REPO_API}/labels/bug`, name: n === 1 ? 'bug' : 'ui', color: 'd73a4a', default: n === 1, description: "Something isn't working" };
}

function issue(n: number): Record<string, Json> {
  const url = `${REPO_API}/issues/${String(n)}`;
  return {
    url,
    repository_url: REPO_API,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${WEB}/${OWNER}/${REPO}/issues/${String(n)}`,
    id: 5000 + n,
    node_id: `I_${String(n)}`,
    number: n,
    title: `Login page is blank (${String(n)})`,
    user: user(1),
    labels: [label(1)],
    state: 'open',
    locked: false,
    assignee: null,
    assignees: [user(2)],
    milestone: null,
    comments: 2,
    created_at: WHEN,
    updated_at: WHEN,
    closed_at: null,
    body: 'The login page shows nothing after the 1.2 upgrade.',
  };
}

function branchRef(name: string): Record<string, Json> {
  return { label: `${OWNER}:${name}`, ref: name, sha: SHA, user: user(1), repo: repository(1) };
}

function pullRequest(n: number): Record<string, Json> {
  const url = `${REPO_API}/pulls/${String(n)}`;
  const html = `${WEB}/${OWNER}/${REPO}/pull/${String(n)}`;
  return {
    url,
    id: 7000 + n,
    node_id: `PR_${String(n)}`,
    html_url: html,
    diff_url: `${html}.diff`,
    patch_url: `${html}.patch`,
    issue_url: `${REPO_API}/issues/${String(n)}`,
    number: n,
    state: 'open',
    locked: false,
    title: `Fix login (${String(n)})`,
    user: user(1),
    body: 'Fixes the blank login page.',
    created_at: WHEN,
    updated_at: WHEN,
    closed_at: null,
    merged_at: null,
    merge_commit_sha: null,
    assignee: null,
    assignees: [],
    requested_reviewers: [user(2)],
    labels: [label(1)],
    head: branchRef('fix-login'),
    base: branchRef('main'),
  };
}

const AUTHOR = { name: 'Octo Cat', email: 'octocat@users.noreply.github.com', date: WHEN };

function gitCommit(): Record<string, Json> {
  return {
    sha: SHA,
    node_id: 'C_1',
    url: `${REPO_API}/git/commits/${SHA}`,
    author: AUTHOR,
    committer: AUTHOR,
    message: 'Add docs',
    tree: { sha: TREE_SHA, url: `${REPO_API}/git/trees/${TREE_SHA}` },
    parents: [{ sha: TREE_SHA, url: `${REPO_API}/git/commits/${TREE_SHA}` }],
  };
}

function listedCommit(n: number): Record<string, Json> {
  return {
    sha: SHA,
    node_id: `C_${String(n)}`,
    commit: { author: AUTHOR, committer: AUTHOR, message: `Commit number ${String(n)}`, tree: { sha: TREE_SHA, url: `${REPO_API}/git/trees/${TREE_SHA}` }, url: `${REPO_API}/git/commits/${SHA}`, comment_count: 0 },
    url: `${REPO_API}/commits/${SHA}`,
    html_url: `${WEB}/${OWNER}/${REPO}/commit/${SHA}`,
    comments_url: `${REPO_API}/commits/${SHA}/comments`,
  };
}

function review(n: number): Record<string, Json> {
  return {
    id: 8000 + n,
    node_id: `PRR_${String(n)}`,
    user: user(2),
    body: 'Looks good',
    state: 'APPROVED',
    html_url: `${WEB}/${OWNER}/${REPO}/pull/1#pullrequestreview-${String(n)}`,
    pull_request_url: `${REPO_API}/pulls/1`,
    commit_id: SHA,
    submitted_at: WHEN,
    author_association: 'MEMBER',
  };
}

function reviewComment(n: number): Record<string, Json> {
  const url = `${REPO_API}/pulls/comments/${String(n)}`;
  return {
    url,
    id: 9000 + n,
    node_id: `PRRC_${String(n)}`,
    pull_request_review_id: 8001,
    diff_hunk: '@@ -16,33 +16,40 @@ public class Connection',
    path: 'src/login.ts',
    position: 1,
    original_position: 4,
    commit_id: SHA,
    original_commit_id: SHA,
    user: user(2),
    body: 'Please check for an empty session here.',
    created_at: WHEN,
    updated_at: WHEN,
    html_url: `${WEB}/${OWNER}/${REPO}/pull/1#discussion-${String(n)}`,
    pull_request_url: `${REPO_API}/pulls/1`,
    author_association: 'MEMBER',
    _links: { self: { href: url }, html: { href: `${WEB}/${OWNER}/${REPO}/pull/1` }, pull_request: { href: `${REPO_API}/pulls/1` } },
  };
}

function changedFile(n: number): Record<string, Json> {
  const filename = `src/file-${String(n)}.ts`;
  return {
    sha: SHA,
    filename,
    status: 'modified',
    additions: 10,
    deletions: 2,
    changes: 12,
    blob_url: `${WEB}/${OWNER}/${REPO}/blob/${SHA}/${filename}`,
    raw_url: `${WEB}/${OWNER}/${REPO}/raw/${SHA}/${filename}`,
    contents_url: `${REPO_API}/contents/${filename}?ref=${SHA}`,
    patch: '@@ -1,2 +1,10 @@\n-old line\n+new line',
  };
}

function statusCheck(n: number): Record<string, Json> {
  return { url: `${REPO_API}/statuses/${SHA}`, state: 'success', description: 'Build passed', target_url: 'https://ci.example.test/builds/1', context: `ci/build-${String(n)}`, created_at: WHEN, updated_at: WHEN };
}

function codeResult(n: number): Record<string, Json> {
  return { name: `file-${String(n)}.ts`, path: `src/file-${String(n)}.ts`, sha: SHA, url: `${REPO_API}/contents/src/file-${String(n)}.ts`, git_url: `${REPO_API}/git/blobs/${SHA}`, html_url: `${WEB}/${OWNER}/${REPO}/blob/main/src/file-${String(n)}.ts`, repository: repository(1), score: 1 };
}

function searchResults(items: Json[]): Json {
  return { total_count: items.length, incomplete_results: false, items };
}

function issueComment(): Record<string, Json> {
  return { id: 9900, node_id: 'IC_1', url: `${REPO_API}/issues/comments/9900`, html_url: `${WEB}/${OWNER}/${REPO}/issues/1#issuecomment-9900`, body: 'Fixed in 1.2.3', user: user(1), created_at: WHEN, updated_at: WHEN, issue_url: `${REPO_API}/issues/1`, author_association: 'MEMBER' };
}

const REPOS = '/repos/:owner/:repo';
const PULL = `${REPOS}/pulls/:number`;

const MESSAGES: Record<number, string> = {
  401: 'Bad credentials',
  403: 'Resource not accessible by personal access token',
  404: 'Not Found',
  422: 'Validation Failed',
  429: 'API rate limit exceeded for user ID 1.',
  500: 'Server Error',
};

export const GITHUB_API: ApiProfile = {
  name: 'github',
  hosts: ['api.github.com'],
  errorBody: (status) => ({ message: MESSAGES[status] ?? 'Error', documentation_url: DOCS, status: String(status) }),
  routes: [
    route('POST', `${REPOS}/forks`, objectReplies({ ...repository(2), parent: repository(1), source: repository(1) }, 'description'), 202),
    route('GET', `${REPOS}/git/refs/heads/*`, objectReplies(reference('main'), 'ref')),
    route('POST', `${REPOS}/git/refs`, objectReplies(reference('feature'), 'ref'), 201),
    route('PATCH', `${REPOS}/git/refs/heads/*`, objectReplies(reference('main'), 'ref')),
    route('GET', '/search/repositories', listReplies((n) => repository(n), searchResults)),
    route('POST', '/user/repos', objectReplies(repository(1), 'description'), 201),
    route('GET', `${REPOS}/contents/*`, objectReplies(fileContent('README.md', 'IyBXaWRnZXRzCg=='), 'content', largeBase64)),
    route('PUT', `${REPOS}/contents/*`, objectReplies({ content: fileContent('README.md', 'IyBXaWRnZXRzCg=='), commit: { ...gitCommit(), html_url: `${WEB}/${OWNER}/${REPO}/commit/${SHA}`, parents: [{ sha: TREE_SHA, url: `${REPO_API}/git/commits/${TREE_SHA}`, html_url: `${WEB}/${OWNER}/${REPO}/commit/${TREE_SHA}` }] } }, 'content'), 201),
    route('POST', `${REPOS}/git/trees`, objectReplies({ sha: TREE_SHA, url: `${REPO_API}/git/trees/${TREE_SHA}`, tree: [{ path: 'docs/a.md', mode: '100644', type: 'blob', size: 1, sha: SHA, url: `${REPO_API}/git/blobs/${SHA}` }], truncated: false }, 'url'), 201),
    route('POST', `${REPOS}/git/commits`, objectReplies(gitCommit(), 'message'), 201),
    route('POST', `${REPOS}/issues`, objectReplies(issue(1), 'body'), 201),
    route('GET', `${REPOS}/issues`, listReplies((n) => issue(n))),
    route('GET', `${REPOS}/issues/:number`, objectReplies(issue(1), 'body')),
    route('PATCH', `${REPOS}/issues/:number`, objectReplies(issue(1), 'body')),
    route('POST', `${REPOS}/issues/:number/comments`, objectReplies(issueComment(), 'body'), 201),
    route('POST', `${REPOS}/pulls`, objectReplies(pullRequest(1), 'body'), 201),
    route('GET', `${REPOS}/pulls`, listReplies((n) => pullRequest(n))),
    route('GET', PULL, objectReplies(pullRequest(1), 'body')),
    route('POST', `${PULL}/reviews`, objectReplies(review(1), 'body')),
    route('GET', `${PULL}/reviews`, listReplies((n) => review(n))),
    route('PUT', `${PULL}/merge`, objectReplies({ sha: SHA, merged: true, message: 'Pull Request successfully merged' }, 'message')),
    route('GET', `${PULL}/files`, listReplies((n) => changedFile(n))),
    route('PUT', `${PULL}/update-branch`, objectReplies({ message: 'Updating pull request branch.', url: `${WEB}/${OWNER}/${REPO}/pull/1` }, 'message'), 202),
    route('GET', `${PULL}/comments`, listReplies((n) => reviewComment(n))),
    route('GET', `${REPOS}/commits/:sha/status`, listReplies((n) => statusCheck(n), (statuses) => ({ state: 'success', statuses, sha: SHA, total_count: statuses.length }))),
    route('GET', `${REPOS}/commits`, listReplies((n) => listedCommit(n))),
    route('GET', '/search/code', listReplies((n) => codeResult(n), searchResults)),
    route('GET', '/search/issues', listReplies((n) => issue(n), searchResults)),
    route('GET', '/search/users', listReplies((n) => ({ ...user(n), score: 1 }), searchResults)),
  ],
};
