/**
 * The fake GitLab REST API (gitlab.com/api/v4): the routes the gitlab server's
 * nine tools call. Replies follow GitLab's documented examples. Where GitLab's
 * real reply and the server's schema disagree (a file create or update answers
 * only `file_path` and `branch`), the fake answers as GitLab does.
 */
import { largeBase64, listReplies, objectReplies, route, type ApiProfile, type Json } from '../api.ts';

const WEB = 'https://gitlab.com';
const WHEN = '2026-12-01T09:00:00.000Z';
const COMMIT = 'ed899a2f4b50b4370feeea94676502b42383c746';
const PROJECT = '/api/v4/projects/:id';

function user(n: number): Record<string, Json> {
  const username = `gitlab-user-${String(n)}`;
  return { id: n, username, name: `GitLab User ${String(n)}`, state: 'active', avatar_url: `${WEB}/uploads/${username}.png`, web_url: `${WEB}/${username}` };
}

function project(n: number): Record<string, Json> {
  const name = n === 1 ? 'backend' : `backend-${String(n)}`;
  const path = `acme/${name}`;
  return {
    id: 4820 + n,
    name,
    path_with_namespace: path,
    visibility: 'private',
    owner: user(1),
    web_url: `${WEB}/${path}`,
    description: 'The acme backend service',
    fork: false,
    ssh_url_to_repo: `git@gitlab.com:${path}.git`,
    http_url_to_repo: `${WEB}/${path}.git`,
    created_at: WHEN,
    last_activity_at: WHEN,
    default_branch: 'main',
  };
}

function fileContent(): Record<string, Json> {
  return {
    file_name: 'main.py',
    file_path: 'src/main.py',
    size: 22,
    encoding: 'base64',
    content: 'cHJpbnQoImhlbGxvIHdvcmxkIikK',
    content_sha256: '4c294617b60715c1d218e61164a3abd4808a4284cbc30e6728a01ad9aada4481',
    ref: 'main',
    blob_id: '79f7bbd25901e8334750839545a9bd021f0e4c83',
    commit_id: COMMIT,
    last_commit_id: COMMIT,
  };
}

function issue(): Record<string, Json> {
  return {
    id: 76,
    iid: 6,
    project_id: 4821,
    title: 'Crash on startup',
    description: 'The service exits at once on a cold start.',
    state: 'opened',
    author: user(1),
    assignees: [user(2)],
    labels: [],
    milestone: null,
    created_at: WHEN,
    updated_at: WHEN,
    closed_at: null,
    web_url: `${WEB}/acme/backend/-/issues/6`,
  };
}

function mergeRequest(): Record<string, Json> {
  return {
    id: 99,
    iid: 12,
    project_id: 4821,
    title: 'Fix login',
    description: 'Fixes the blank login page.',
    state: 'opened',
    merged: false,
    author: user(1),
    assignees: [user(2)],
    source_branch: 'fix-login',
    target_branch: 'main',
    diff_refs: { base_sha: COMMIT, head_sha: COMMIT, start_sha: COMMIT },
    web_url: `${WEB}/acme/backend/-/merge_requests/12`,
    created_at: WHEN,
    updated_at: WHEN,
    merged_at: null,
    closed_at: null,
    merge_commit_sha: null,
  };
}

function commit(): Record<string, Json> {
  return {
    id: COMMIT,
    short_id: COMMIT.slice(0, 8),
    title: 'Add docs',
    message: 'Add docs',
    author_name: 'GitLab User 1',
    author_email: 'user1@example.test',
    authored_date: WHEN,
    committer_name: 'GitLab User 1',
    committer_email: 'user1@example.test',
    committed_date: WHEN,
    created_at: WHEN,
    web_url: `${WEB}/acme/backend/-/commit/${COMMIT}`,
    parent_ids: ['ae1d9fb46aa2b07ee9836d49862ec4e2c46fbbba'],
  };
}

function fork(): Record<string, Json> {
  const parent = project(1);
  return {
    ...project(2),
    forked_from_project: { name: parent['name'], path_with_namespace: parent['path_with_namespace'], owner: { username: 'gitlab-user-1', id: 1, avatar_url: `${WEB}/uploads/gitlab-user-1.png` }, web_url: parent['web_url'] },
  };
}

const branch = { name: 'release-2.0', commit: { id: COMMIT, short_id: COMMIT.slice(0, 8), title: 'Add docs', web_url: `${WEB}/acme/backend/-/commit/${COMMIT}` }, merged: false, protected: false, default: false, web_url: `${WEB}/acme/backend/-/tree/release-2.0` };
const savedFile = { file_path: 'VERSION', branch: 'main' };

const MESSAGES: Record<number, string> = {
  401: '401 Unauthorized',
  403: '403 Forbidden',
  404: '404 Project Not Found',
  429: 'Retry later',
  500: '500 Internal Server Error',
};

export const GITLAB_API: ApiProfile = {
  name: 'gitlab',
  hosts: ['gitlab.com'],
  errorBody: (status) => ({ message: MESSAGES[status] ?? `${String(status)} Error` }),
  routes: [
    route('POST', `${PROJECT}/fork`, objectReplies(fork(), 'description'), 201),
    route('POST', `${PROJECT}/repository/branches`, objectReplies(branch, 'name'), 201),
    route('GET', `${PROJECT}/repository/files/:path`, objectReplies(fileContent(), 'content', largeBase64)),
    route('POST', `${PROJECT}/repository/files/:path`, objectReplies(savedFile, 'file_path'), 201),
    route('PUT', `${PROJECT}/repository/files/:path`, objectReplies(savedFile, 'file_path')),
    route('POST', `${PROJECT}/issues`, objectReplies(issue(), 'description'), 201),
    route('POST', `${PROJECT}/merge_requests`, objectReplies(mergeRequest(), 'description'), 201),
    route('POST', `${PROJECT}/repository/commits`, objectReplies(commit(), 'message'), 201),
    route('GET', '/api/v4/projects', listReplies((n) => project(n))),
    route('POST', '/api/v4/projects', objectReplies(project(1), 'description'), 201),
  ],
};
