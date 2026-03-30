const express = require("express");
const session = require("express-session");
const multer = require("multer");
const xlsx = require("xlsx");
const sqlite3 = require("sqlite3").verbose();
const bcrypt = require("bcryptjs");
const path = require("path");
const fs = require("fs");
const util = require("util");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = "admin";
const ADMIN_PASSWORD = "admin123";
const MATERIAL_LIFETIME_HOURS = 48;
const EXPIRING_SOON_HOURS = 6;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const MATERIALS_DIR = path.join(ROOT_DIR, "uploads", "materials");
const DB_PATH = path.join(DATA_DIR, "app.db");

for (const dir of [DATA_DIR, MATERIALS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const db = new sqlite3.Database(DB_PATH);
const get = util.promisify(db.get.bind(db));
const all = util.promisify(db.all.bind(db));

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(error) {
      if (error) {
        reject(error);
        return;
      }
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

async function initDatabase() {
  await run(`
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('student', 'teacher')),
      group_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER NOT NULL DEFAULT 0,
      group_id INTEGER NOT NULL,
      uploaded_by TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (group_id) REFERENCES groups(id)
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS material_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('view', 'download')),
      event_date TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (material_id) REFERENCES materials(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function normalizeHeader(header) {
  return String(header || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

function normalizeRole(value) {
  const role = String(value || "")
    .trim()
    .toLowerCase();

  if (["teacher", "oqituvchi", "ustoz"].includes(role)) {
    return "teacher";
  }

  return "student";
}

function extractValue(row, keys) {
  for (const key of keys) {
    if (row[key] !== undefined && String(row[key]).trim() !== "") {
      return String(row[key]).trim();
    }
  }
  return "";
}

async function findOrCreateGroup(name) {
  const existing = await get("SELECT id, name FROM groups WHERE lower(name) = lower(?)", [name]);
  if (existing) {
    return existing;
  }

  const result = await run("INSERT INTO groups (name) VALUES (?)", [name]);
  return { id: result.lastID, name };
}

async function createOrUpdateUser({ fullName, username, password, role, groupId }) {
  const passwordHash = await bcrypt.hash(password, 10);
  const existingUser = await get("SELECT id FROM users WHERE lower(username) = lower(?)", [
    username,
  ]);

  if (existingUser) {
    await run(
      `
        UPDATE users
        SET full_name = ?, password_hash = ?, role = ?, group_id = ?
        WHERE id = ?
      `,
      [fullName, passwordHash, role, groupId, existingUser.id]
    );

    return "updated";
  }

  await run(
    `
      INSERT INTO users (full_name, username, password_hash, role, group_id)
      VALUES (?, ?, ?, ?, ?)
    `,
    [fullName, username, passwordHash, role, groupId]
  );

  return "created";
}

async function refreshUserSession(req) {
  if (!req.session.user || req.session.user.type !== "user") {
    return;
  }

  const user = await get(
    `
      SELECT u.id, u.full_name, u.username, u.role, u.group_id, g.name AS group_name
      FROM users u
      JOIN groups g ON g.id = u.group_id
      WHERE u.id = ?
    `,
    [req.session.user.id]
  );

  if (!user) {
    req.session.user = null;
    return;
  }

  req.session.user = {
    type: "user",
    id: user.id,
    fullName: user.full_name,
    username: user.username,
    role: user.role,
    groupId: user.group_id,
    groupName: user.group_name,
  };
}

function formatBytes(size) {
  if (!size) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(value >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function parseSqliteDateTime(value) {
  if (!value) {
    return null;
  }

  return new Date(`${String(value).replace(" ", "T")}Z`);
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : parseSqliteDateTime(value);
  if (!date || Number.isNaN(date.getTime())) {
    return "-";
  }

  return new Intl.DateTimeFormat("uz-UZ", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Tashkent",
  }).format(date);
}

function describeTimeLeft(diffMs) {
  if (diffMs <= 0) {
    return "Muddati tugagan";
  }

  const totalHours = Math.ceil(diffMs / (1000 * 60 * 60));
  if (totalHours < 1) {
    return "1 soatdan kam vaqt qoldi";
  }

  if (totalHours < 24) {
    return `${totalHours} soat qoldi`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours ? `${days} kun ${hours} soat qoldi` : `${days} kun qoldi`;
}

function decorateMaterial(material) {
  if (!material) {
    return null;
  }

  const createdAt = parseSqliteDateTime(material.created_at);
  const expiresAt = createdAt
    ? new Date(createdAt.getTime() + MATERIAL_LIFETIME_HOURS * 60 * 60 * 1000)
    : null;
  const diffMs = expiresAt ? expiresAt.getTime() - Date.now() : 0;
  const isExpired = !expiresAt || diffMs <= 0;
  const isClosingSoon =
    !isExpired && diffMs <= EXPIRING_SOON_HOURS * 60 * 60 * 1000;

  return {
    ...material,
    created_at_label: formatDateTime(createdAt),
    expires_at: expiresAt ? expiresAt.toISOString() : null,
    expires_at_label: formatDateTime(expiresAt),
    isExpired,
    isClosingSoon,
    statusLabel: isExpired ? "Yopilgan" : isClosingSoon ? "Yakunlanmoqda" : "Faol",
    timeLeftLabel: describeTimeLeft(diffMs),
  };
}

function buildFallbackPath(req) {
  if (req.session.user?.type === "admin") {
    return "/admin/dashboard";
  }

  if (req.session.user?.type === "user") {
    return "/dashboard";
  }

  return "/";
}

function deleteFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

async function recordMaterialEvent(materialId, userId, eventType) {
  const eventDate = new Date().toISOString().slice(0, 10);
  await run(
    `
      INSERT INTO material_events (material_id, user_id, event_type, event_date)
      VALUES (?, ?, ?, ?)
    `,
    [materialId, userId, eventType, eventDate]
  );
}

async function getMaterialById(materialId) {
  return get(
    `
      SELECT m.*, g.name AS group_name
      FROM materials m
      JOIN groups g ON g.id = m.group_id
      WHERE m.id = ?
    `,
    [materialId]
  );
}

function userCanAccessMaterial(sessionUser, material) {
  if (!sessionUser || !material) {
    return false;
  }

  if (sessionUser.type === "admin") {
    return true;
  }

  return sessionUser.type === "user" && sessionUser.groupId === material.group_id;
}

const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

const materialUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, MATERIALS_DIR),
    filename: (_req, file, callback) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
      callback(null, `${Date.now()}-${safeName}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
});

app.set("view engine", "ejs");
app.set("views", path.join(ROOT_DIR, "views"));

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(ROOT_DIR, "public")));
app.use(
  session({
    secret: "xta-24-au-secret-key",
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 1000 * 60 * 60 * 8,
    },
  })
);

app.use(async (req, res, next) => {
  try {
    await refreshUserSession(req);
    res.locals.flash = req.session.flash || null;
    res.locals.sessionUser = req.session.user || null;
    res.locals.isAdmin = req.session.user?.type === "admin";
    res.locals.formatBytes = formatBytes;
    res.locals.formatDateTime = formatDateTime;
    res.locals.materialLifetimeHours = MATERIAL_LIFETIME_HOURS;
    delete req.session.flash;
    next();
  } catch (error) {
    next(error);
  }
});

function requireAdmin(req, res, next) {
  if (req.session.user?.type !== "admin") {
    setFlash(req, "error", "Admin sahifasiga kirish uchun login qiling.");
    res.redirect("/");
    return;
  }

  next();
}

function requireUser(req, res, next) {
  if (req.session.user?.type !== "user") {
    setFlash(req, "error", "Foydalanuvchi sahifasiga kirish uchun login qiling.");
    res.redirect("/");
    return;
  }

  next();
}

app.get("/", (req, res) => {
  if (req.session.user?.type === "admin") {
    res.redirect("/admin/dashboard");
    return;
  }

  if (req.session.user?.type === "user") {
    res.redirect("/dashboard");
    return;
  }

  res.render("login", {
    pageTitle: "Tizimga kirish",
  });
});

app.post("/login", async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "").trim();

    if (!username || !password) {
      setFlash(req, "error", "Login va parolni to'ldiring.");
      res.redirect("/");
      return;
    }

    if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
      req.session.user = {
        type: "admin",
        username: ADMIN_USERNAME,
        fullName: "Boshqaruvchi Admin",
      };
      setFlash(req, "success", "Admin kabinetiga xush kelibsiz.");
      res.redirect("/admin/dashboard");
      return;
    }

    const user = await get(
      `
        SELECT u.*, g.name AS group_name
        FROM users u
        JOIN groups g ON g.id = u.group_id
        WHERE lower(u.username) = lower(?)
      `,
      [username]
    );

    if (!user) {
      setFlash(req, "error", "Bunday foydalanuvchi topilmadi.");
      res.redirect("/");
      return;
    }

    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      setFlash(req, "error", "Parol noto'g'ri.");
      res.redirect("/");
      return;
    }

    req.session.user = {
      type: "user",
      id: user.id,
      fullName: user.full_name,
      username: user.username,
      role: user.role,
      groupId: user.group_id,
      groupName: user.group_name,
    };

    setFlash(req, "success", "Tizimga muvaffaqiyatli kirdingiz.");
    res.redirect("/dashboard");
  } catch (error) {
    next(error);
  }
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/");
  });
});

app.get("/admin/template", requireAdmin, (_req, res) => {
  const rows = [
    ["full_name", "username", "password", "role", "group"],
    ["Ali Valiyev", "ali01", "123456", "student", "7-A"],
    ["Malika Karimova", "malika01", "123456", "teacher", "7-A"],
  ];
  const workbook = xlsx.utils.book_new();
  const sheet = xlsx.utils.aoa_to_sheet(rows);
  xlsx.utils.book_append_sheet(workbook, sheet, "Users");
  const buffer = xlsx.write(workbook, { type: "buffer", bookType: "xlsx" });

  res.setHeader(
    "Content-Disposition",
    'attachment; filename="user-import-template.xlsx"'
  );
  res.type(
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  res.send(buffer);
});

app.get("/admin/dashboard", requireAdmin, async (_req, res, next) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [overview, groups, users, materials, dailyStats, materialStats] =
      await Promise.all([
        get(
          `
            SELECT
              (SELECT COUNT(*) FROM users) AS total_users,
              (SELECT COUNT(*) FROM groups) AS total_groups,
              (SELECT COUNT(*) FROM materials) AS total_materials
          `
        ),
        all(
          `
            SELECT g.id, g.name, COUNT(u.id) AS member_count
            FROM groups g
            LEFT JOIN users u ON u.group_id = g.id
            GROUP BY g.id
            ORDER BY g.name
          `
        ),
        all(
          `
            SELECT u.id, u.full_name, u.username, u.role, u.created_at, g.name AS group_name, g.id AS group_id
            FROM users u
            JOIN groups g ON g.id = u.group_id
            ORDER BY g.name, u.full_name
          `
        ),
        all(
          `
            SELECT m.id, m.title, m.original_name, m.file_size, m.created_at, g.name AS group_name
            FROM materials m
            JOIN groups g ON g.id = m.group_id
            ORDER BY datetime(m.created_at) DESC
          `
        ),
        all(
          `
            SELECT
              event_date,
              COUNT(DISTINCT CASE WHEN event_type = 'view' THEN user_id END) AS viewers,
              COUNT(DISTINCT CASE WHEN event_type = 'download' THEN user_id END) AS downloaders
            FROM material_events
            GROUP BY event_date
            ORDER BY event_date DESC
            LIMIT 7
          `
        ),
        all(
          `
            SELECT
              m.id,
              m.title,
              m.created_at,
              g.name AS group_name,
              COUNT(DISTINCT CASE WHEN me.event_type = 'view' THEN me.user_id END) AS viewers_today,
              COUNT(DISTINCT CASE WHEN me.event_type = 'download' THEN me.user_id END) AS downloaders_today
            FROM materials m
            JOIN groups g ON g.id = m.group_id
            LEFT JOIN material_events me
              ON me.material_id = m.id
             AND me.event_date = ?
            GROUP BY m.id
            ORDER BY datetime(m.created_at) DESC
          `,
          [today]
        ),
      ]);

    const decoratedMaterials = materials.map(decorateMaterial);
    const decoratedMaterialStats = materialStats.map((item) => decorateMaterial(item));
    const activeMaterials = decoratedMaterials.filter((item) => !item.isExpired);
    const expiredMaterials = decoratedMaterials.filter((item) => item.isExpired);
    const expiringSoonCount = activeMaterials.filter((item) => item.isClosingSoon).length;
    const teacherCount = users.filter((user) => user.role === "teacher").length;
    const studentCount = users.length - teacherCount;

    res.render("admin-dashboard", {
      pageTitle: "Admin dashboard",
      overview: {
        ...overview,
        active_materials: activeMaterials.length,
        expired_materials: expiredMaterials.length,
        expiring_soon: expiringSoonCount,
        teacher_count: teacherCount,
        student_count: studentCount,
      },
      groups,
      users,
      materials: decoratedMaterials,
      activeMaterials,
      expiredMaterials,
      dailyStats,
      materialStats: decoratedMaterialStats,
      today,
    });
  } catch (error) {
    next(error);
  }
});

app.post(
  "/admin/groups",
  requireAdmin,
  async (req, res, next) => {
    try {
      const groupName = String(req.body.group_name || "").trim();
      if (!groupName) {
        setFlash(req, "error", "Guruh nomini kiriting.");
        res.redirect("/admin/dashboard");
        return;
      }

      await findOrCreateGroup(groupName);
      setFlash(req, "success", `Guruh saqlandi: ${groupName}`);
      res.redirect("/admin/dashboard");
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  "/admin/users",
  requireAdmin,
  async (req, res, next) => {
    try {
      const fullName = String(req.body.full_name || "").trim();
      const username = String(req.body.username || "").trim();
      const password = String(req.body.password || "").trim();
      const role = normalizeRole(req.body.role);
      const groupId = Number(req.body.group_id);
      const group = await get("SELECT id, name FROM groups WHERE id = ?", [groupId]);

      if (!fullName || !username || !password || !group) {
        setFlash(req, "error", "Manual qo'shish uchun barcha maydonlarni to'ldiring.");
        res.redirect("/admin/dashboard");
        return;
      }

      const result = await createOrUpdateUser({
        fullName,
        username,
        password,
        role,
        groupId: group.id,
      });

      setFlash(
        req,
        "success",
        result === "created"
          ? `${fullName} tizimga qo'shildi.`
          : `${fullName} ma'lumotlari yangilandi.`
      );
      res.redirect("/admin/dashboard");
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  "/admin/users/:id/group",
  requireAdmin,
  async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      const groupId = Number(req.body.group_id);

      if (!userId || !groupId) {
        setFlash(req, "error", "Foydalanuvchi yoki guruh noto'g'ri tanlandi.");
        res.redirect("/admin/dashboard");
        return;
      }

      await run("UPDATE users SET group_id = ? WHERE id = ?", [groupId, userId]);
      setFlash(req, "success", "Foydalanuvchi guruhi yangilandi.");
      res.redirect("/admin/dashboard");
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  "/admin/import-users",
  requireAdmin,
  importUpload.single("excel_file"),
  async (req, res, next) => {
    try {
      if (!req.file) {
        setFlash(req, "error", "Excel fayl tanlanmadi.");
        res.redirect("/admin/dashboard");
        return;
      }

      const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
      const firstSheetName = workbook.SheetNames[0];

      if (!firstSheetName) {
        setFlash(req, "error", "Excel ichida sheet topilmadi.");
        res.redirect("/admin/dashboard");
        return;
      }

      const rawRows = xlsx.utils.sheet_to_json(workbook.Sheets[firstSheetName], {
        defval: "",
      });

      if (!rawRows.length) {
        setFlash(req, "error", "Excel bo'sh ko'rinmoqda.");
        res.redirect("/admin/dashboard");
        return;
      }

      let importedCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;

      for (const rawRow of rawRows) {
        const row = Object.fromEntries(
          Object.entries(rawRow).map(([key, value]) => [normalizeHeader(key), value])
        );

        const fullName = extractValue(row, ["full_name", "fullname", "name", "fio"]);
        const username = extractValue(row, ["username", "login"]);
        const password = extractValue(row, ["password", "parol"]);
        const groupName = extractValue(row, ["group", "guruh", "group_name"]);
        const role = normalizeRole(extractValue(row, ["role", "lavozim"]));

        if (!fullName || !username || !password || !groupName) {
          skippedCount += 1;
          continue;
        }

        const group = await findOrCreateGroup(groupName);
        const result = await createOrUpdateUser({
          fullName,
          username,
          password,
          role,
          groupId: group.id,
        });

        if (result === "updated") {
          updatedCount += 1;
        } else {
          importedCount += 1;
        }
      }

      setFlash(
        req,
        "success",
        `Import tugadi. Yangi: ${importedCount}, yangilandi: ${updatedCount}, o'tkazib yuborildi: ${skippedCount}.`
      );
      res.redirect("/admin/dashboard");
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  "/admin/materials",
  requireAdmin,
  materialUpload.single("material_file"),
  async (req, res, next) => {
    try {
      const title = String(req.body.title || "").trim();
      const groupId = Number(req.body.group_id);
      const group = await get("SELECT id, name FROM groups WHERE id = ?", [groupId]);

      if (!req.file) {
        setFlash(req, "error", "Yuklanadigan faylni tanlang.");
        res.redirect("/admin/dashboard");
        return;
      }

      if (!group) {
        deleteFileIfExists(req.file.path);
        setFlash(req, "error", "Guruh topilmadi.");
        res.redirect("/admin/dashboard");
        return;
      }

      await run(
        `
          INSERT INTO materials (title, original_name, stored_name, mime_type, file_size, group_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        [
          title || req.file.originalname,
          req.file.originalname,
          req.file.filename,
          req.file.mimetype || "",
          req.file.size || 0,
          group.id,
        ]
      );

      setFlash(
        req,
        "success",
        `Topshiriq ${group.name} guruhiga yuborildi va ${MATERIAL_LIFETIME_HOURS} soatdan keyin avtomatik yopiladi.`
      );
      res.redirect("/admin/dashboard");
    } catch (error) {
      next(error);
    }
  }
);

app.get("/dashboard", requireUser, async (req, res, next) => {
  try {
    const materials = await all(
      `
        SELECT id, title, original_name, file_size, created_at
        FROM materials
        WHERE group_id = ?
        ORDER BY datetime(created_at) DESC
      `,
      [req.session.user.groupId]
    );

    const decoratedMaterials = materials.map(decorateMaterial);
    const activeMaterials = decoratedMaterials.filter((item) => !item.isExpired);
    const expiredMaterials = decoratedMaterials.filter((item) => item.isExpired);

    res.render("user-dashboard", {
      pageTitle: "Foydalanuvchi kabineti",
      materials: decoratedMaterials,
      activeMaterials,
      expiredMaterials,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/materials/:id/view", async (req, res, next) => {
  try {
    const materialId = Number(req.params.id);
    const material = decorateMaterial(await getMaterialById(materialId));
    const fallback = buildFallbackPath(req);

    if (!material || !userCanAccessMaterial(req.session.user, material)) {
      setFlash(req, "error", "Faylga kirish mumkin emas.");
      res.redirect(fallback);
      return;
    }

    const filePath = path.join(MATERIALS_DIR, material.stored_name);
    if (!fs.existsSync(filePath)) {
      setFlash(req, "error", "Fayl serverdan topilmadi.");
      res.redirect(fallback);
      return;
    }

    if (req.session.user?.type === "user" && material.isExpired) {
      setFlash(req, "error", "Bu topshiriqning 48 soatlik muddati tugagan.");
      res.redirect(fallback);
      return;
    }

    if (req.session.user?.type === "user") {
      await recordMaterialEvent(material.id, req.session.user.id, "view");
    }

    res.type(material.mime_type || "application/octet-stream");
    res.sendFile(filePath);
  } catch (error) {
    next(error);
  }
});

app.get("/materials/:id/download", async (req, res, next) => {
  try {
    const materialId = Number(req.params.id);
    const material = decorateMaterial(await getMaterialById(materialId));
    const fallback = buildFallbackPath(req);

    if (!material || !userCanAccessMaterial(req.session.user, material)) {
      setFlash(req, "error", "Faylni yuklab olish mumkin emas.");
      res.redirect(fallback);
      return;
    }

    const filePath = path.join(MATERIALS_DIR, material.stored_name);
    if (!fs.existsSync(filePath)) {
      setFlash(req, "error", "Fayl serverdan topilmadi.");
      res.redirect(fallback);
      return;
    }

    if (req.session.user?.type === "user" && material.isExpired) {
      setFlash(req, "error", "Bu topshiriqning 48 soatlik muddati tugagan.");
      res.redirect(fallback);
      return;
    }

    if (req.session.user?.type === "user") {
      await recordMaterialEvent(material.id, req.session.user.id, "download");
    }

    res.download(filePath, material.original_name);
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, _next) => {
  console.error(error);
  if (error instanceof multer.MulterError) {
    setFlash(req, "error", "Fayl hajmi limitdan oshib ketdi yoki upload xatosi yuz berdi.");
  } else {
    setFlash(req, "error", "Kutilmagan xatolik yuz berdi.");
  }

  const fallback = buildFallbackPath(req);
  res.redirect(fallback);
});

const initPromise = initDatabase();

if (require.main === module) {
  initPromise
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Server started on http://localhost:${PORT}`);
      });
    })
    .catch((error) => {
      console.error("Failed to initialize app:", error);
      process.exit(1);
    });
}

module.exports = { app, initPromise };
