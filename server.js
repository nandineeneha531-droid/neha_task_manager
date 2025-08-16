import express from "express";
import bodyParser from "body-parser";
import cors from "cors";
import morgan from "morgan";
import Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";

const app = express();
app.use(cors());
app.use(morgan("dev"));
app.use(bodyParser.json());

// --- DB setup ---
const db = new Database("data.db");
db.pragma("journal_mode = WAL");

// Create tables
db.exec(`
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ownerId INTEGER NOT NULL,
  description TEXT,
  createdAt TEXT NOT NULL DEFAULT (datetime('now')),
  updatedAt TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (ownerId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_members (
  projectId INTEGER NOT NULL,
  userId INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Owner','Editor','Viewer')),
  PRIMARY KEY (projectId, userId),
  FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL CHECK (status IN ('To Do','In Progress','Done')),
  dueDate TEXT, -- ISO-8601: YYYY-MM-DD
  parentTaskId INTEGER,
  createdAt TEXT NOT NULL DEFAULT (datetime('now')),
  updatedAt TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (parentTaskId) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tasks_projectId ON tasks(projectId);
CREATE INDEX IF NOT EXISTS idx_tasks_parentTaskId ON tasks(parentTaskId);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_dueDate ON tasks(dueDate);
`);

// Seed minimal mock data if empty
const userCount = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
if (userCount === 0) {
    const insUser = db.prepare(`INSERT INTO users (name, email) VALUES (?, ?)`);
    const u1 = insUser.run("User A", "a@example.com").lastInsertRowid;
    const u2 = insUser.run("User B", "b@example.com").lastInsertRowid;

    const insProject = db.prepare(`INSERT INTO projects (name, ownerId, description) VALUES (?, ?, ?)`);
    const p1 = insProject.run("Website Redesign", u1, "Revamp company site").lastInsertRowid;

    // owner is also a member with Owner role
    const insMember = db.prepare(`INSERT INTO project_members (projectId, userId, role) VALUES (?, ?, ?)`);
    insMember.run(p1, u1, "Owner");
    insMember.run(p1, u2, "Editor");

    const insTask = db.prepare(`
    INSERT INTO tasks (projectId, name, description, status, dueDate, parentTaskId)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
    const t1 = insTask.run(p1, "Design UI Mockups", "Figma screens", "In Progress", "2025-06-10", null).lastInsertRowid;
    insTask.run(p1, "Create Login Screen", "Auth page", "To Do", "2025-06-05", t1);
}

// --- Mock Auth (bonus optional) ---
app.use((req, res, next) => {
    // Hardcode current user as User A (id=1)
    req.currentUserId = 1;
    next();
});

// --- Helpers ---
function getRole(projectId, userId) {
    const row = db.prepare(
        `SELECT role FROM project_members WHERE projectId = ? AND userId = ?`
    ).get(projectId, userId);
    return row?.role || null;
}

function requireProjectMembership(req, res, next) {
    const projectId = Number(req.params.projectId || req.params.id);
    const role = getRole(projectId, req.currentUserId);
    if (!role) return res.status(403).json({ error: "Access denied: not a project member." });
    req.memberRole = role;
    next();
}

function requireRole(allowed) {
    return (req, res, next) => {
        if (!req.memberRole) return res.status(500).json({ error: "Role not resolved." });
        if (!allowed.includes(req.memberRole)) {
            return res.status(403).json({ error: `Requires role: ${allowed.join(" or ")}` });
        }
        next();
    };
}

function nowISO() {
    return new Date().toISOString().slice(0, 19).replace("T", " ");
}

function buildTaskTree(flatTasks) {
    const map = new Map();
    flatTasks.forEach(t => map.set(t.id, { ...t, subTasks: [] }));
    const roots = [];
    map.forEach(task => {
        if (task.parentTaskId) {
            const parent = map.get(task.parentTaskId);
            if (parent) parent.subTasks.push(task);
            else roots.push(task); // orphan fallback
        } else {
            roots.push(task);
        }
    });
    return roots;
}

// --- Users CRUD ---
app.get("/users", (req, res) => {
    const rows = db.prepare(`SELECT id, name, email FROM users ORDER BY id`).all();
    res.json(rows);
});

app.post("/users", (req, res) => {
    const { name, email } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    try {
        const id = db.prepare(`INSERT INTO users (name, email) VALUES (?, ?)`).run(name, email ?? null).lastInsertRowid;
        const user = db.prepare(`SELECT id, name, email FROM users WHERE id = ?`).get(id);
        res.status(201).json(user);
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.put("/users/:id", (req, res) => {
    const id = Number(req.params.id);
    const { name, email } = req.body;
    const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
    if (!u) return res.status(404).json({ error: "User not found" });
    try {
        db.prepare(`UPDATE users SET name = COALESCE(?, name), email = COALESCE(?, email) WHERE id = ?`)
            .run(name ?? null, email ?? null, id);
        const updated = db.prepare(`SELECT id, name, email FROM users WHERE id = ?`).get(id);
        res.json(updated);
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.delete("/users/:id", (req, res) => {
    const id = Number(req.params.id);
    const info = db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
    if (info.changes === 0) return res.status(404).json({ error: "User not found" });
    res.json({ ok: true });
});

// --- Projects ---
/**
 * List all projects the current user is part of (owned or shared),
 * along with the current user's role.
 */
app.get("/projects", (req, res) => {
    const rows = db.prepare(`
    SELECT p.id, p.name, p.description, p.ownerId, p.createdAt, p.updatedAt,
           pm.role AS currentUserRole
    FROM projects p
    JOIN project_members pm ON pm.projectId = p.id
    WHERE pm.userId = ?
    ORDER BY p.id DESC
  `).all(req.currentUserId);
    res.json(rows);
});

app.post("/projects", (req, res) => {
    const { name, description } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });

    const tx = db.transaction(() => {
        const id = db.prepare(`INSERT INTO projects (name, ownerId, description, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)`).run(name, req.currentUserId, description ?? null, nowISO(), nowISO()).lastInsertRowid;
        // Add owner membership
        db.prepare(`INSERT INTO project_members (projectId, userId, role) VALUES (?, ?, 'Owner')`)
            .run(id, req.currentUserId);
        return id;
    });

    const id = tx();
    const project = db.prepare(`
    SELECT p.*, 'Owner' AS currentUserRole FROM projects p WHERE p.id = ?
  `).get(id);
    res.status(201).json(project);
});

// Update project (Owner only)
app.put("/projects/:id", requireProjectMembership, requireRole(["Owner"]), (req, res) => {
    const id = Number(req.params.id);
    const { name, description } = req.body;
    const p = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
    if (!p) return res.status(404).json({ error: "Project not found" });

    db.prepare(`UPDATE projects SET
    name = COALESCE(?, name),
    description = COALESCE(?, description),
    updatedAt = ?
  WHERE id = ?`).run(name ?? null, description ?? null, nowISO(), id);

    const updated = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
    res.json(updated);
});

// Delete project (Owner only)
app.delete("/projects/:id", requireProjectMembership, requireRole(["Owner"]), (req, res) => {
    const id = Number(req.params.id);
    const info = db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
    if (info.changes === 0) return res.status(404).json({ error: "Project not found" });
    res.json({ ok: true });
});

// Share a project (Owner only) -> assign or update role for user
app.post("/projects/:id/share", requireProjectMembership, requireRole(["Owner"]), (req, res) => {
    const id = Number(req.params.id);
    const { userId, role } = req.body;
    if (!userId || !["Viewer", "Editor", "Owner"].includes(role))
        return res.status(400).json({ error: "userId and valid role are required" });

    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    const existing = db.prepare(`SELECT * FROM project_members WHERE projectId = ? AND userId = ?`)
        .get(id, userId);

    if (existing) {
        db.prepare(`UPDATE project_members SET role = ? WHERE projectId = ? AND userId = ?`)
            .run(role, id, userId);
    } else {
        db.prepare(`INSERT INTO project_members (projectId, userId, role) VALUES (?, ?, ?)`)
            .run(id, userId, role);
    }

    res.json({ ok: true });
});

// Get project members with roles
app.get("/projects/:id/members", requireProjectMembership, (req, res) => {
    const id = Number(req.params.id);
    const members = db.prepare(`
    SELECT pm.userId, u.name, u.email, pm.role
    FROM project_members pm
    JOIN users u ON u.id = pm.userId
    WHERE pm.projectId = ?
    ORDER BY pm.role DESC, u.name ASC
  `).all(id);
    res.json(members);
});

// --- Tasks (within a project) ---
// List tasks with filters (all members can read)
app.get("/projects/:projectId/tasks", requireProjectMembership, (req, res) => {
    const projectId = Number(req.params.projectId);
    const { status, dueFrom, dueTo, q } = req.query;

    const clauses = [`projectId = ?`];
    const params = [projectId];

    if (status && ["To Do", "In Progress", "Done"].includes(status)) {
        clauses.push(`status = ?`);
        params.push(status);
    }
    if (dueFrom) { clauses.push(`date(dueDate) >= date(?)`); params.push(dueFrom); }
    if (dueTo) { clauses.push(`date(dueDate) <= date(?)`); params.push(dueTo); }
    if (q) {
        clauses.push(`(name LIKE ? OR description LIKE ?)`);
        params.push(`%${q}%`, `%${q}%`);
    }

    const rows = db.prepare(`
    SELECT id, projectId, name, description, status, dueDate, parentTaskId, createdAt, updatedAt
    FROM tasks
    WHERE ${clauses.join(" AND ")}
    ORDER BY COALESCE(dueDate, '9999-12-31') ASC, id ASC
  `).all(...params);

    res.json(rows);
});

// Tree view (all members can read)
app.get("/projects/:projectId/tasks/tree", requireProjectMembership, (req, res) => {
    const projectId = Number(req.params.projectId);
    const rows = db.prepare(`
    SELECT id, projectId, name, description, status, dueDate, parentTaskId, createdAt, updatedAt
    FROM tasks
    WHERE projectId = ?
    ORDER BY COALESCE(dueDate, '9999-12-31') ASC, id ASC
  `).all(projectId);
    res.json(buildTaskTree(rows));
});

// Create task (Editor/Owner)
app.post("/projects/:projectId/tasks", requireProjectMembership, requireRole(["Editor", "Owner"]), (req, res) => {
    const projectId = Number(req.params.projectId);
    const { name, description, status = "To Do", dueDate, parentTaskId } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    if (!["To Do", "In Progress", "Done"].includes(status))
        return res.status(400).json({ error: "invalid status" });

    // Validate parent belongs to same project if provided
    if (parentTaskId) {
        const p = db.prepare(`SELECT id FROM tasks WHERE id = ? AND projectId = ?`).get(parentTaskId, projectId);
        if (!p) return res.status(400).json({ error: "parentTaskId not in this project" });
    }

    const id = db.prepare(`
    INSERT INTO tasks (projectId, name, description, status, dueDate, parentTaskId, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(projectId, name, description ?? null, status, dueDate ?? null, parentTaskId ?? null, nowISO(), nowISO()).lastInsertRowid;

    const task = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id);
    res.status(201).json(task);
});

// Update task (Editor/Owner)
app.put("/projects/:projectId/tasks/:taskId", requireProjectMembership, requireRole(["Editor", "Owner"]), (req, res) => {
    const projectId = Number(req.params.projectId);
    const taskId = Number(req.params.taskId);
    const task = db.prepare(`SELECT * FROM tasks WHERE id = ? AND projectId = ?`).get(taskId, projectId);
    if (!task) return res.status(404).json({ error: "Task not found" });

    const { name, description, status, dueDate, parentTaskId } = req.body;

    // If changing parent, ensure valid and avoid cycles
    if (parentTaskId !== undefined) {
        if (parentTaskId === null) {
            // ok (become root)
        } else {
            if (parentTaskId === taskId) return res.status(400).json({ error: "Task cannot be its own parent" });
            const parent = db.prepare(`SELECT * FROM tasks WHERE id = ? AND projectId = ?`).get(parentTaskId, projectId);
            if (!parent) return res.status(400).json({ error: "parentTaskId not in this project" });

            // Detect cycle: check if new parent is a descendant of this task
            const descendants = db.prepare(`WITH RECURSIVE sub(id) AS (
        SELECT id FROM tasks WHERE parentTaskId = ?
        UNION ALL
        SELECT t.id FROM tasks t JOIN sub s ON t.parentTaskId = s.id
      ) SELECT id FROM sub;`).all(taskId).map(r => r.id);
            if (descendants.includes(parentTaskId)) {
                return res.status(400).json({ error: "Cycle detected in task hierarchy" });
            }
        }
    }

    const newStatus = status ? (["To Do", "In Progress", "Done"].includes(status) ? status : null) : null;
    if (status && !newStatus) return res.status(400).json({ error: "invalid status" });

    db.prepare(`
    UPDATE tasks SET
      name = COALESCE(?, name),
      description = COALESCE(?, description),
      status = COALESCE(?, status),
      dueDate = COALESCE(?, dueDate),
      parentTaskId = COALESCE(?, parentTaskId),
      updatedAt = ?
    WHERE id = ? AND projectId = ?
  `).run(
        name ?? null,
        description ?? null,
        newStatus ?? null,
        dueDate ?? null,
        parentTaskId === undefined ? null : parentTaskId,
        nowISO(),
        taskId,
        projectId
    );

    const updated = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
    res.json(updated);
});

// Delete task (Editor/Owner)
app.delete("/projects/:projectId/tasks/:taskId", requireProjectMembership, requireRole(["Editor", "Owner"]), (req, res) => {
    const projectId = Number(req.params.projectId);
    const taskId = Number(req.params.taskId);
    const info = db.prepare(`DELETE FROM tasks WHERE id = ? AND projectId = ?`).run(taskId, projectId);
    if (info.changes === 0) return res.status(404).json({ error: "Task not found" });
    res.json({ ok: true });
});

// --- Convenience: project by id (all members can read) ---
app.get("/projects/:id", requireProjectMembership, (req, res) => {
    const id = Number(req.params.id);
    const project = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    res.json({ ...project, currentUserRole: req.memberRole });
});

// --- Health ---
app.get("/", (req, res) => {
    res.json({ ok: true, service: "Task Manager Backend", requestId: uuidv4() });
});

// --- Start ---
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
