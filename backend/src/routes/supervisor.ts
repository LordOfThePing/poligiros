import { Hono } from "hono"
import bcrypt from "bcryptjs"
import { prisma } from "../lib/prisma.js"
import { ModuleItemKind, Prisma, TestType } from "@prisma/client"
import { uploadToR2, deleteFromR2, isR2Configured } from "../lib/r2.js"
import { checkUpload, buildObjectKey, ALLOWED_EXTENSIONS, MAX_UPLOAD_BYTES } from "../lib/uploads.js"
import {
  sendSupervisionReviewedEmail,
  sendCoachInviteEmail,
  sendPoolAddedEmail,
  sendCohortAddedEmail,
  sendSignupApprovedEmail,
  sendSubmissionReviewedEmail,
  sendCoachPasswordResetEmail,
} from "../lib/email.js"
import { randomBytes } from "node:crypto"
import { getSettings, clampDays, clampDaysOrUnlimited, daysFromNow, daysFromNowOrNull } from "../lib/settings.js"
import { supervisorRecipient } from "../lib/notify.js"
import { normalizeEmail } from "../lib/normalizeEmail.js"
import { getCoachAccess } from "../lib/cohort.js"
import { latestCoachTestResult } from "../lib/duplaTest.js"
import type { AppVariables } from "../lib/types.js"

const supervisor = new Hono<{ Variables: AppVariables }>()

/** Max bytes for images (comment photos + module covers). 25 MB like other uploads. */
const COMMENT_IMAGE_MAX_BYTES = 25 * 1024 * 1024
/** Collision-proof R2 key for an image. */
function buildCommentImageKey(scopeId: string, fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "jpg"
  return `images/${scopeId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
}

/* ─────────────────────────────────────────
   Stats
───────────────────────────────────────── */

/** GET /supervisor/stats */
supervisor.get("/stats", async (c) => {
  const now = new Date()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

  const [activeStudents, pendingTests, pendingSupervisions, reviewsThisMonth] =
    await Promise.all([
      prisma.user.count({ where: { role: "STUDENT_COACH" } }),
      prisma.testAssignment.count({ where: { completedAt: null } }),
      prisma.supervisionRequest.count({ where: { status: "PENDING" } }),
      prisma.supervisionRequest.count({
        where: { status: "REVIEWED", reviewedAt: { gte: startOfMonth } },
      }),
    ])

  return c.json({
    activeStudents,
    pendingTests,
    pendingSupervisions,
    reviewsThisMonth,
  })
})

/**
 * GET /supervisor/notifications — badge counts for the supervisor sidebar.
 * How many items are waiting for her review right now.
 */
supervisor.get("/notifications", async (c) => {
  const [pendingSupervisions, pendingSubmissions, pendingSignups] = await Promise.all([
    prisma.supervisionRequest.count({ where: { status: "PENDING" } }),
    prisma.moduleItemSubmission.count({ where: { reviewedAt: null } }),
    prisma.signupRequest.count({ where: { status: "PENDING" } }),
  ])
  return c.json({ pendingSupervisions, pendingSubmissions, pendingSignups })
})

/* ─────────────────────────────────────────
   Activity feed
───────────────────────────────────────── */

/** GET /supervisor/activity */
supervisor.get("/activity", async (c) => {
  const [testResponses, supervisionRequests, sessionRecords] = await Promise.all([
    prisma.testResponse.findMany({
      take: 10,
      orderBy: { submittedAt: "desc" },
      include: {
        assignment: {
          include: {
            test: true,
            client: { include: { student: true } },
          },
        },
      },
    }),
    prisma.supervisionRequest.findMany({
      take: 10,
      orderBy: { createdAt: "desc" },
      include: {
        student: true,
        assignment: {
          include: { test: true, client: true },
        },
      },
    }),
    prisma.sessionRecord.findMany({
      take: 10,
      orderBy: { createdAt: "desc" },
      include: { student: true, client: true },
    }),
  ])

  type ActivityEvent = { type: string; description: string; date: Date }

  const events: ActivityEvent[] = [
    ...testResponses.map((r) => ({
      type: "test_submitted",
      description: `${r.assignment.client.student.name} envió el test "${r.assignment.test.title}" de ${r.assignment.client.name}`,
      date: r.submittedAt,
    })),
    ...supervisionRequests.map((s) => ({
      type: "supervision_sent",
      description: `${s.student.name} envió supervisión para "${s.assignment.test.title}" de ${s.assignment.client.name}`,
      date: s.createdAt,
    })),
    ...sessionRecords.map((s) => ({
      type: "session_recorded",
      description: `${s.student.name} registró la sesión #${s.sessionNum} con ${s.client.name}`,
      date: s.createdAt,
    })),
  ]

  events.sort((a, b) => b.date.getTime() - a.date.getTime())
  return c.json(events.slice(0, 10))
})

/* ─────────────────────────────────────────
   Students
───────────────────────────────────────── */

/** GET /supervisor/students */
supervisor.get("/students", async (c) => {
  const students = await prisma.user.findMany({
    where: { role: "STUDENT_COACH" },
    include: {
      enrollments: { include: { cohort: true } },
      poolMemberships: { include: { pool: { select: { id: true, name: true } } } },
      coacheeProfile: {
        include: { assignments: { select: { completedAt: true } } },
      },
      clients: {
        include: {
          assignments: { include: { response: true } },
        },
      },
      moduleProgress: true,
      moduleItemProgress: true,
      sessionRecords: { orderBy: { createdAt: "desc" }, take: 1 },
    },
    orderBy: { name: "asc" },
  })

  const result = await Promise.all(
    students.map(async (s) => {
      const cohortIds = s.enrollments.map((e) => e.cohortId)
      // Released module ids for the coach's cohorts → how many modules/items they can work through.
      const releases = cohortIds.length
        ? await prisma.moduleRelease.findMany({
            where: {
              cohortId: { in: cohortIds },
              released: true,
              OR: [{ availableFrom: null }, { availableFrom: { lte: new Date() } }],
            },
            select: { moduleId: true },
          })
        : []
      const moduleIds = [...new Set(releases.map((r) => r.moduleId))]
      const modules = moduleIds.length
        ? await prisma.module.findMany({
            where: { id: { in: moduleIds }, published: true },
            select: { _count: { select: { items: true } } },
          })
        : []
      const modulesTotal = modules.length
      const itemsTotal = modules.reduce((sum, m) => sum + m._count.items, 0)
      const itemsDone = s.moduleItemProgress.length

      // The coach's OWN self-tests submitted to Gaby (on their coachee profile).
      const ownTestsSubmitted =
        s.coacheeProfile?.assignments.filter((a) => a.completedAt).length ?? 0

      return {
        id: s.id,
        name: s.name,
        email: s.email,
        cohort: s.enrollments[0]?.cohort?.name ?? "Sin CIC",
        cohorts: s.enrollments.map((e) => ({ id: e.cohort.id, name: e.cohort.name })),
        pools: s.poolMemberships.map((m) => ({ id: m.pool.id, name: m.pool.name })),
        clientCount: s.clients.length,
        modulesDone: s.moduleProgress.length,
        modulesTotal,
        itemsDone,
        itemsTotal,
        ownTestsSubmitted,
        pending: s.password === null, // invited but not yet registered
        lastActivity:
          s.sessionRecords[0]?.createdAt ??
          s.enrollments[0]?.enrolledAt ??
          s.createdAt,
      }
    })
  )

  return c.json(result)
})

/** GET /supervisor/students/:id */
supervisor.get("/students/:id", async (c) => {
  const id = c.req.param("id")

  const student = await prisma.user.findUnique({
    where: { id },
    include: {
      enrollments: { include: { cohort: true } },
      poolMemberships: { include: { pool: true } },
      moduleAccess: { select: { moduleId: true } },
      clients: {
        include: {
          assignments: {
            include: { test: true, response: true, supervision: true },
          },
          sessions: { orderBy: { sessionNum: "asc" } },
        },
        orderBy: { createdAt: "asc" },
      },
      moduleProgress: {
        include: { module: true },
        orderBy: { completedAt: "asc" },
      },
      supervisionRequests: {
        include: {
          assignment: { include: { test: true, client: true } },
          supervisor: true,
        },
        orderBy: { createdAt: "desc" },
      },
      sessionRecords: {
        include: { client: true },
        orderBy: { createdAt: "desc" },
      },
    },
  })

  if (!student) return c.json({ error: "Not found" }, 404)
  // Never leak the password hash / invite token; expose a `pending` flag instead.
  const { password, inviteToken, moduleAccess, ...rest } = student
  return c.json({
    ...rest,
    pending: password === null,
    moduleAccessIds: moduleAccess.map((m) => m.moduleId),
  })
})

/**
 * PUT /supervisor/students/:id — edit a coach's profile data.
 * Whitelisted fields only: name, email, phone, especialidad, bio. Email is
 * unique, so a clash returns 409.
 */
supervisor.put("/students/:id", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)

  const existing = await prisma.user.findUnique({ where: { id } })
  if (!existing || existing.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }

  const data: { name?: string; email?: string; phone?: string | null; especialidad?: string | null; bio?: string | null } = {}

  if (body.name !== undefined) {
    const name = String(body.name).trim()
    if (!name) return c.json({ error: "El nombre no puede estar vacío" }, 400)
    data.name = name
  }
  if (body.email !== undefined) {
    const email = normalizeEmail(body.email)
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.json({ error: "Email inválido" }, 400)
    }
    if (email !== existing.email) {
      const clash = await prisma.user.findUnique({ where: { email } })
      if (clash) return c.json({ error: "Ya existe un usuario con ese email" }, 409)
    }
    data.email = email
  }
  if (body.phone !== undefined) data.phone = String(body.phone).trim() || null
  if (body.especialidad !== undefined) data.especialidad = String(body.especialidad).trim() || null
  if (body.bio !== undefined) data.bio = String(body.bio).trim() || null

  if (Object.keys(data).length === 0) return c.json({ error: "Nada para actualizar" }, 400)

  const updated = await prisma.user.update({ where: { id }, data })
  const { password, inviteToken, ...safe } = updated as unknown as Record<string, unknown>
  return c.json(safe)
})

/**
 * PUT /supervisor/students/:id/memberships — body: { cohortIds: string[] }
 * Replace the coach's CIC memberships (add/remove) in one call. Only valid for
 * a coach; verified that every cohort exists.
 */
supervisor.put("/students/:id/memberships", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)

  const student = await prisma.user.findUnique({ where: { id } })
  if (!student || student.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }

  const cohortIds = Array.isArray(body.cohortIds)
    ? [...new Set((body.cohortIds as string[]).filter(Boolean))]
    : null
  if (cohortIds === null) return c.json({ error: "Enviá una lista cohortIds" }, 400)

  if (cohortIds.length > 0) {
    const found = await prisma.cohort.findMany({
      where: { id: { in: cohortIds } },
      select: { id: true },
    })
    if (found.length !== cohortIds.length) {
      return c.json({ error: "Algún CIC no existe" }, 400)
    }
  }

  await prisma.$transaction([
    prisma.enrollment.deleteMany({ where: { userId: id } }),
    ...cohortIds.map((cohortId) =>
      prisma.enrollment.create({ data: { userId: id, cohortId } })
    ),
  ])

  const access = await getCoachAccess(id)
  return c.json({ cohorts: access.cohorts, cohortIds: access.cohortIds })
})

/**
 * PUT /supervisor/students/:id/pool-memberships — body: { poolIds: string[] }
 * Replace the coach's coach-pool memberships in one call, mirroring
 * PUT /students/:id/memberships for CICs.
 */
supervisor.put("/students/:id/pool-memberships", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)

  const student = await prisma.user.findUnique({ where: { id } })
  if (!student || student.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }

  const poolIds = Array.isArray(body.poolIds)
    ? [...new Set((body.poolIds as string[]).filter(Boolean))]
    : null
  if (poolIds === null) return c.json({ error: "Enviá una lista poolIds" }, 400)

  if (poolIds.length > 0) {
    const found = await prisma.coachPool.findMany({
      where: { id: { in: poolIds } },
      select: { id: true },
    })
    if (found.length !== poolIds.length) {
      return c.json({ error: "Algún pool no existe" }, 400)
    }
  }

  await prisma.$transaction([
    prisma.poolMembership.deleteMany({ where: { userId: id } }),
    ...poolIds.map((poolId) =>
      prisma.poolMembership.create({ data: { userId: id, poolId } })
    ),
  ])

  const access = await getCoachAccess(id)
  return c.json({ pools: access.pools, poolIds: access.poolIds })
})

/**
 * PUT /supervisor/students/:id/module-access
 * body: { mode: "TOTAL" | "PARCIAL", moduleIds?: string[] }
 *
 * TOTAL: the coach sees everything their CIC released (whitelist cleared).
 * PARCIAL: the coach only sees the modules in `moduleIds` (intersected with
 * whatever the CIC released — the whitelist can only narrow, never widen).
 */
supervisor.put("/students/:id/module-access", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)

  const student = await prisma.user.findUnique({ where: { id } })
  if (!student || student.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }

  const mode = body.mode
  if (mode !== "TOTAL" && mode !== "PARCIAL") {
    return c.json({ error: "mode debe ser TOTAL o PARCIAL" }, 400)
  }

  const moduleIds =
    mode === "PARCIAL"
      ? Array.isArray(body.moduleIds)
        ? [...new Set((body.moduleIds as string[]).filter(Boolean))]
        : []
      : []

  if (moduleIds.length > 0) {
    const found = await prisma.module.findMany({
      where: { id: { in: moduleIds } },
      select: { id: true },
    })
    if (found.length !== moduleIds.length) {
      return c.json({ error: "Algún módulo no existe" }, 400)
    }
  }

  await prisma.$transaction([
    prisma.user.update({ where: { id }, data: { moduleAccessMode: mode } }),
    prisma.userModuleAccess.deleteMany({ where: { userId: id } }),
    ...moduleIds.map((moduleId) =>
      prisma.userModuleAccess.create({ data: { userId: id, moduleId } })
    ),
  ])

  return c.json({ mode, moduleIds })
})

/**
 * DELETE /supervisor/students/:id
 * Permanently remove a coach and everything they own: their clients, the
 * coach-as-coachee profile and their self-tests, enrollments, progress,
 * submissions, comments, supervisions and session records. R2 blobs attached to
 * the coach's comments are also removed. Best-effort per object.
 */
supervisor.delete("/students/:id", async (c) => {
  const id = c.req.param("id")
  const student = await prisma.user.findUnique({ where: { id } })
  if (!student || student.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }

  // Comment images owned by this coach live in R2 and must be removed by hand.
  const commentImages = await prisma.moduleItemComment.findMany({
    where: { userId: id, imageKey: { not: null } },
    select: { imageKey: true },
  })

  // Everything that hangs off the coach, in dependency order.
  const clientIds = (
    await prisma.client.findMany({
      where: { OR: [{ studentId: id }, { userId: id }] },
      select: { id: true },
    })
  ).map((r) => r.id)

  const assignmentIds =
    clientIds.length > 0
      ? (
          await prisma.testAssignment.findMany({
            where: { clientId: { in: clientIds } },
            select: { id: true },
          })
        ).map((r) => r.id)
      : []

  const ops: Prisma.PrismaPromise<unknown>[] = []

  if (assignmentIds.length > 0) {
    ops.push(
      prisma.testResetRequest.deleteMany({ where: { assignmentId: { in: assignmentIds } } }),
      prisma.supervisionRequest.deleteMany({ where: { assignmentId: { in: assignmentIds } } }),
      prisma.testResponse.deleteMany({ where: { assignmentId: { in: assignmentIds } } }),
      prisma.testAssignment.deleteMany({ where: { id: { in: assignmentIds } } })
    )
  }
  if (clientIds.length > 0) {
    ops.push(
      prisma.sessionRecord.deleteMany({ where: { clientId: { in: clientIds } } }),
      prisma.client.deleteMany({ where: { id: { in: clientIds } } })
    )
  }

  // Coach-referenced rows (also covered by DB cascades where present, deleted
  // here explicitly for clarity + to free the FKs without cascade).
  ops.push(
    prisma.enrollment.deleteMany({ where: { userId: id } }),
    prisma.poolMembership.deleteMany({ where: { userId: id } }),
    prisma.moduleProgress.deleteMany({ where: { userId: id } }),
    prisma.moduleItemProgress.deleteMany({ where: { userId: id } }),
    prisma.moduleItemSubmission.deleteMany({ where: { userId: id } }),
    prisma.moduleItemComment.deleteMany({ where: { userId: id } }),
    prisma.supervisionRequest.deleteMany({ where: { studentId: id } }),
    prisma.sessionRecord.deleteMany({ where: { studentId: id } }),
    prisma.testResetRequest.deleteMany({ where: { requestedById: id } })
  )

  ops.push(prisma.user.delete({ where: { id } }))

  await prisma.$transaction(ops)
  await Promise.all(commentImages.map((i) => deleteFromR2(i.imageKey!).catch(() => {})))

  return c.json({ ok: true })
})

/**
 * POST /supervisor/students/:id/reset-password — body: { password? }
 * Invalidates the coach's password and forces them to choose a new one at their
 * next login. If a `password` is given it becomes the temporary one; otherwise a
 * random one is generated and emailed. Called for a registered coach (one with a
 * password already set); a pending invite uses resend-invite instead.
 */
supervisor.post("/students/:id/reset-password", async (c) => {
  const id = c.req.param("id")
  const { password } = await c.req.json().catch(() => ({ password: undefined }))

  const user = await prisma.user.findUnique({ where: { id } })
  if (!user || user.role !== "STUDENT_COACH") {
    return c.json({ error: "Estudiante no encontrado" }, 404)
  }
  if (!user.password) {
    return c.json({ error: "Este coach todavía no se registró. Usá reenvío de invitación." }, 400)
  }

  const temp = password && String(password).trim()
    ? String(password).trim()
    : randomBytes(9).toString("base64url")

  await prisma.user.update({
    where: { id },
    data: { password: await bcrypt.hash(temp, 12), mustChangePassword: true },
  })

  sendCoachPasswordResetEmail(user.email, temp).catch(() => {})
  return c.json({ ok: true, tempPassword: temp })
})

/* ─────────────────────────────────────────
   Supervision
───────────────────────────────────────── */

/** GET /supervisor/supervision */
supervisor.get("/supervision", async (c) => {
  const cohortId = c.req.query("cohortId")

  const requests = await prisma.supervisionRequest.findMany({
    where: cohortId ? { student: { enrollments: { some: { cohortId } } } } : {},
    include: {
      student: {
        select: {
          id: true,
          name: true,
          enrollments: { include: { cohort: { select: { id: true, name: true } } } },
          poolMemberships: { include: { pool: { select: { id: true, name: true } } } },
        },
      },
      assignment: {
        include: { test: true, client: true, response: true },
      },
    },
    orderBy: { createdAt: "desc" },
  })

  return c.json(
    requests.map((r) => ({
      ...r,
      student: {
        id: r.student.id,
        name: r.student.name,
        cohorts: r.student.enrollments.map((e) => e.cohort),
        pools: r.student.poolMemberships.map((m) => m.pool),
      },
    }))
  )
})

/** POST /supervisor/supervision/:id/review */
supervisor.post("/supervision/:id/review", async (c) => {
  const user = c.get("user")
  const id = c.req.param("id")
  const { supervisorNotes, coachFeedback } = await c.req.json()

  const existing = await prisma.supervisionRequest.findUnique({ where: { id } })
  const alreadyReviewed = existing?.status === "REVIEWED"

  const request = await prisma.supervisionRequest.update({
    where: { id },
    data: {
      supervisorId: user.id,
      supervisorNotes,
      coachFeedback,
      status: "REVIEWED",
      reviewedAt: alreadyReviewed ? existing!.reviewedAt : new Date(),
    },
    include: {
      student: true,
      assignment: { include: { test: true, client: true } },
    },
  })

  // Fire-and-forget email to student — only the first time it's reviewed,
  // so editing a typo afterwards doesn't re-notify.
  if (!alreadyReviewed) {
    sendSupervisionReviewedEmail(
      request.student.email,
      request.assignment.client.name,
      request.assignment.test.title,
      supervisorNotes ?? ""
    ).catch(() => {})
  }

  return c.json(request)
})

/* ─────────────────────────────────────────
   Test reset requests (coach asks; supervisor approves → wipes the result)
───────────────────────────────────────── */

/** GET /supervisor/reset-requests — pending requests to wipe a submitted test. */
supervisor.get("/reset-requests", async (c) => {
  const requests = await prisma.testResetRequest.findMany({
    where: { status: "PENDING" },
    include: {
      requestedBy: true,
      assignment: { include: { test: true, client: true } },
    },
    orderBy: { createdAt: "desc" },
  })
  return c.json(requests)
})

/** POST /supervisor/reset-requests/:id/approve — wipe the result + reopen the test. */
supervisor.post("/reset-requests/:id/approve", async (c) => {
  const user = c.get("user")
  const id = c.req.param("id")

  const request = await prisma.testResetRequest.findUnique({
    where: { id },
    include: { assignment: true },
  })
  if (!request) return c.json({ error: "Not found" }, 404)
  if (request.status !== "PENDING") return c.json({ error: "Solicitud ya resuelta" }, 409)

  const assignmentId = request.assignmentId
  const hasWindow = Boolean(request.assignment.completeBy)

  await prisma.$transaction([
    prisma.testResponse.deleteMany({ where: { assignmentId } }),
    prisma.supervisionRequest.deleteMany({ where: { assignmentId } }),
    prisma.testAssignment.update({
      where: { id: assignmentId },
      data: {
        completedAt: null,
        // Re-open the magic-link window so the coachee can retake it.
        ...(hasWindow ? { completeBy: daysFromNowOrNull((await getSettings()).testCompleteDays) } : {}),
      },
    }),
    prisma.testResetRequest.update({
      where: { id },
      data: { status: "APPROVED", reviewedById: user.id, reviewedAt: new Date() },
    }),
  ])

  return c.json({ ok: true })
})

/** POST /supervisor/reset-requests/:id/reject */
supervisor.post("/reset-requests/:id/reject", async (c) => {
  const user = c.get("user")
  const id = c.req.param("id")

  const request = await prisma.testResetRequest.findUnique({ where: { id } })
  if (!request) return c.json({ error: "Not found" }, 404)
  if (request.status !== "PENDING") return c.json({ error: "Solicitud ya resuelta" }, 409)

  const updated = await prisma.testResetRequest.update({
    where: { id },
    data: { status: "REJECTED", reviewedById: user.id, reviewedAt: new Date() },
  })
  return c.json(updated)
})

/**
 * POST /supervisor/assignments/:id/reset-direct
 * Direct action: wipe a completed test result and reopen it so the coach/coachee
 * can take it again — without requiring a prior reset request. Also clears the
 * revocation flag (in case it was pending-revoked) and the supervision thread.
 */
supervisor.post("/assignments/:id/reset-direct", async (c) => {
  const id = c.req.param("id")
  const assignment = await prisma.testAssignment.findUnique({
    where: { id },
    include: { test: true, client: true },
  })
  if (!assignment) return c.json({ error: "Asignación no encontrada" }, 404)

  const hasWindow = Boolean(assignment.completeBy)
  await prisma.$transaction([
    prisma.testResponse.deleteMany({ where: { assignmentId: id } }),
    prisma.supervisionRequest.deleteMany({ where: { assignmentId: id } }),
    prisma.testResetRequest.deleteMany({ where: { assignmentId: id } }),
    prisma.testAssignment.update({
      where: { id },
      data: {
        completedAt: null,
        accessRevokedAt: null,
        // Re-open the magic-link window so the coachee can retake it.
        ...(hasWindow ? { completeBy: daysFromNowOrNull((await getSettings()).testCompleteDays) } : {}),
      },
    }),
  ])

  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Cohorts
───────────────────────────────────────── */

/** GET /supervisor/cohorts */
supervisor.get("/cohorts", async (c) => {
  const cohorts = await prisma.cohort.findMany({
    orderBy: { startDate: "desc" },
    include: {
      enrollments: { include: { user: true } },
      _count: { select: { enrollments: true } },
    },
  })
  return c.json(cohorts)
})

/** POST /supervisor/cohorts */
supervisor.post("/cohorts", async (c) => {
  const { name, startDate } = await c.req.json()

  const trimmed = String(name ?? "").trim()
  if (!trimmed) return c.json({ error: "El nombre no puede estar vacío" }, 400)
  const start = new Date(startDate)
  if (Number.isNaN(start.getTime())) return c.json({ error: "Fecha de inicio inválida" }, 400)

  const cohort = await prisma.cohort.create({
    data: { name: trimmed, startDate: start, active: true },
    include: {
      enrollments: { include: { user: true } },
      _count: { select: { enrollments: true } },
    },
  })
  return c.json(cohort, 201)
})

/** PUT /supervisor/cohorts/:id — name, start date, active, Zoom link, permissions. */
supervisor.put("/cohorts/:id", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json()

  // Whitelist: never hand the request body straight to Prisma (it would let a
  // caller rewrite `id`). Each field is optional so the active-toggle can send
  // just `{ active }` and the edit dialog just `{ name, startDate }`.
  const data: {
    name?: string
    startDate?: Date
    active?: boolean
    zoomUrl?: string | null
    practiceEnabled?: boolean
  } = {}

  if (body.name !== undefined) {
    const name = String(body.name).trim()
    if (!name) return c.json({ error: "El nombre no puede estar vacío" }, 400)
    data.name = name
  }
  if (body.startDate !== undefined) {
    const startDate = new Date(body.startDate)
    if (Number.isNaN(startDate.getTime())) return c.json({ error: "Fecha de inicio inválida" }, 400)
    data.startDate = startDate
  }
  if (body.active !== undefined) data.active = Boolean(body.active)
  if (body.practiceEnabled !== undefined) data.practiceEnabled = Boolean(body.practiceEnabled)
  if (body.zoomUrl !== undefined) {
    const raw = String(body.zoomUrl ?? "").trim()
    if (raw === "") {
      data.zoomUrl = null
    } else if (!isSafeUrl(raw)) {
      return c.json({ error: "El link de Zoom debe empezar con http:// o https://" }, 400)
    } else {
      data.zoomUrl = raw
    }
  }

  if (Object.keys(data).length === 0) return c.json({ error: "Nada para actualizar" }, 400)

  const cohort = await prisma.cohort.update({
    where: { id },
    data,
    include: {
      enrollments: { include: { user: true } },
      _count: { select: { enrollments: true } },
    },
  })
  return c.json(cohort)
})

/**
 * POST /supervisor/cohorts/:id/enroll — body: { email, name? }
 *
 * Same behaviour as /pools/:id/enroll: always an invitation, always a mail.
 * An existing coach is enrolled and told; an unknown email gets a pending
 * account (like /coaches/invite) bound to this CIC plus the invite link.
 */
supervisor.post("/cohorts/:id/enroll", async (c) => {
  const supervisorUser = c.get("user")
  const id = c.req.param("id")
  const body = await c.req.json()
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : ""
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!email) return c.json({ error: "Email requerido" }, 400)

  const cohort = await prisma.cohort.findUnique({ where: { id } })
  if (!cohort) return c.json({ error: "CIC no encontrado" }, 404)

  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing && existing.role !== "STUDENT_COACH") {
    return c.json({ error: "El usuario no es un student coach" }, 400)
  }

  // Nobody with that email yet → invite them into the CIC.
  if (!existing) {
    if (!name) {
      return c.json(
        { error: "Ese email todavía no tiene cuenta: agregá el nombre para invitarlo" },
        400
      )
    }
    const inviteToken = randomBytes(32).toString("base64url")
    const coach = await prisma.user.create({
      data: {
        email,
        name,
        role: "STUDENT_COACH",
        password: null,
        inviteToken,
        inviteExpiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    })
    await prisma.enrollment.create({ data: { userId: coach.id, cohortId: id } })
    // Coach-as-coachee Client, so they can take tests later. Same as /coaches/invite.
    await prisma.client
      .create({ data: { studentId: supervisorUser.id, userId: coach.id, name, email } })
      .catch(() => {})

    const link = inviteLink(inviteToken)
    sendCoachInviteEmail(email, name, link, { kind: "cohort", name: cohort.name }).catch(() => {})

    const enrollment = await prisma.enrollment.findUniqueOrThrow({
      where: { userId_cohortId: { userId: coach.id, cohortId: id } },
      include: { user: true },
    })
    return c.json({ ...enrollment, invited: true, link }, 201)
  }

  const enrollment = await prisma.enrollment.upsert({
    where: { userId_cohortId: { userId: existing.id, cohortId: id } },
    update: {},
    create: { userId: existing.id, cohortId: id },
    include: { user: true },
  })

  sendCohortAddedEmail(existing.email, existing.name, cohort.name).catch(() => {})

  return c.json({ ...enrollment, invited: false }, 201)
})

/* ─────────────────────────────────────────
   Coach pools — "coaches certificados". Same idea as a Cohort (a group that
   grants practice with real coachees) but with no modules/coursework: a coach
   lands here manually, after finishing a CIC, to keep practising.
───────────────────────────────────────── */

const TEST_TYPES = Object.values(TestType)

/** GET /supervisor/pools */
supervisor.get("/pools", async (c) => {
  const pools = await prisma.coachPool.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      members: { include: { user: true } },
      _count: { select: { members: true } },
    },
  })
  return c.json(pools)
})

/** POST /supervisor/pools — body: { name } */
supervisor.post("/pools", async (c) => {
  const { name } = await c.req.json()

  const trimmed = String(name ?? "").trim()
  if (!trimmed) return c.json({ error: "El nombre no puede estar vacío" }, 400)

  const pool = await prisma.coachPool.create({
    data: { name: trimmed, active: true },
    include: {
      members: { include: { user: true } },
      _count: { select: { members: true } },
    },
  })
  return c.json(pool, 201)
})

/** PUT /supervisor/pools/:id — name, active, enabledTests. */
supervisor.put("/pools/:id", async (c) => {
  const id = c.req.param("id")
  const body = await c.req.json()

  const data: { name?: string; active?: boolean; enabledTests?: TestType[] } = {}

  if (body.name !== undefined) {
    const name = String(body.name).trim()
    if (!name) return c.json({ error: "El nombre no puede estar vacío" }, 400)
    data.name = name
  }
  if (body.active !== undefined) data.active = Boolean(body.active)
  if (body.enabledTests !== undefined) {
    if (!Array.isArray(body.enabledTests) || body.enabledTests.some((t: unknown) => !TEST_TYPES.includes(t as TestType))) {
      return c.json({ error: "enabledTests inválido" }, 400)
    }
    data.enabledTests = [...new Set(body.enabledTests as TestType[])]
  }

  if (Object.keys(data).length === 0) return c.json({ error: "Nada para actualizar" }, 400)

  const pool = await prisma.coachPool.update({
    where: { id },
    data,
    include: {
      members: { include: { user: true } },
      _count: { select: { members: true } },
    },
  })
  return c.json(pool)
})

/**
 * POST /supervisor/pools/:id/enroll — body: { email, name? }
 *
 * Adding somebody to a pool is always an invitation, so it always ends in a
 * mail. If the email already has an account we just add the membership and
 * tell them; if it does not, we create the pending coach here (same shape as
 * /coaches/invite) instead of making the supervisor copy a signup link by
 * hand and paste it into her own mail client.
 */
supervisor.post("/pools/:id/enroll", async (c) => {
  const supervisorUser = c.get("user")
  const id = c.req.param("id")
  const body = await c.req.json()
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : ""
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!email) return c.json({ error: "Email requerido" }, 400)

  const pool = await prisma.coachPool.findUnique({ where: { id } })
  if (!pool) return c.json({ error: "Pool no encontrado" }, 404)

  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing && existing.role !== "STUDENT_COACH") {
    return c.json({ error: "El usuario no es un student coach" }, 400)
  }

  // Nobody with that email yet → invite them into the pool.
  if (!existing) {
    if (!name) {
      return c.json(
        { error: "Ese email todavía no tiene cuenta: agregá el nombre para invitarlo" },
        400
      )
    }
    const inviteToken = randomBytes(32).toString("base64url")
    const coach = await prisma.user.create({
      data: {
        email,
        name,
        role: "STUDENT_COACH",
        password: null,
        inviteToken,
        inviteExpiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    })
    await prisma.poolMembership.create({ data: { userId: coach.id, poolId: id } })
    // Coach-as-coachee Client, so they can take tests later. Same as /coaches/invite.
    await prisma.client
      .create({ data: { studentId: supervisorUser.id, userId: coach.id, name, email } })
      .catch(() => {})

    const link = inviteLink(inviteToken)
    sendCoachInviteEmail(email, name, link, { kind: "pool", name: pool.name }).catch(() => {})

    const membership = await prisma.poolMembership.findUniqueOrThrow({
      where: { userId_poolId: { userId: coach.id, poolId: id } },
      include: { user: true },
    })
    return c.json({ ...membership, invited: true, link }, 201)
  }

  const membership = await prisma.poolMembership.upsert({
    where: { userId_poolId: { userId: existing.id, poolId: id } },
    update: {},
    create: { userId: existing.id, poolId: id },
    include: { user: true },
  })

  sendPoolAddedEmail(existing.email, existing.name, pool.name).catch(() => {})

  return c.json({ ...membership, invited: false }, 201)
})

/* ─────────────────────────────────────────
   Modules — shared content (cards + links)

   The content of a module is the same for every cohort; what varies is WHEN
   each cohort gets to see it (see "Module releases" below). Nothing is
   uploaded: every resource is a link to Drive / Docs / Zoom / an article.
───────────────────────────────────────── */

/** Cards and their links always come back in display order. */
const moduleItemsInclude = {
  items: {
    orderBy: { orderIndex: "asc" as const },
    include: {
      links: { orderBy: { orderIndex: "asc" as const } },
      test: { select: { id: true, type: true, title: true } },
    },
  },
}

/**
 * Only http(s) links are accepted. Without this a `javascript:` URL would be
 * rendered straight into an anchor href on the student page.
 */
function isSafeUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  try {
    const u = new URL(raw.trim())
    return u.protocol === "http:" || u.protocol === "https:"
  } catch {
    return false
  }
}

/** GET /supervisor/modules */
supervisor.get("/modules", async (c) => {
  const modules = await prisma.module.findMany({
    orderBy: { orderIndex: "asc" },
    include: moduleItemsInclude,
  })
  return c.json(modules)
})

/**
 * GET /supervisor/preview-modules?cohortId=...
 * What a coach of this CIC currently sees in "Mi Programa": modules that are
 * published AND released (with an availableFrom already reached) to that cohort,
 * with their items/links/test. Used so the supervisor can browse a CIC's view
 * and comment on the discussion threads.
 */
supervisor.get("/preview-modules", async (c) => {
  const cohortId = c.req.query("cohortId")

  const where: Record<string, unknown> = { published: true }
  if (cohortId) {
    const releases = await prisma.moduleRelease.findMany({
      where: {
        cohortId,
        released: true,
        OR: [{ availableFrom: null }, { availableFrom: { lte: new Date() } }],
      },
      select: { moduleId: true },
    })
    const ids = releases.map((r) => r.moduleId)
    if (ids.length === 0) return c.json([])
    where.id = { in: ids }
  }

  const modules = await prisma.module.findMany({
    where,
    orderBy: { orderIndex: "asc" },
    include: moduleItemsInclude,
  })
  return c.json(modules)
})

/** POST /supervisor/modules */
supervisor.post("/modules", async (c) => {
  const { title, description, videoUrl, orderIndex } = await c.req.json()

  const trimmed = String(title ?? "").trim()
  if (!trimmed) return c.json({ error: "El titulo no puede estar vacio" }, 400)

  const maxOrder = await prisma.module.aggregate({ _max: { orderIndex: true } })
  const nextOrder = orderIndex ?? (maxOrder._max.orderIndex ?? 0) + 1

  const created = await prisma.module.create({
    data: { title: trimmed, description, videoUrl, orderIndex: nextOrder, published: false },
    include: moduleItemsInclude,
  })
  return c.json(created, 201)
})

/** PUT /supervisor/modules/:id */
supervisor.put("/modules/:id", async (c) => {
  const id = c.req.param("id")
  const { title, description, videoUrl, orderIndex, published } = await c.req.json()

  const updated = await prisma.module.update({
    where: { id },
    data: {
      ...(title !== undefined ? { title: String(title).trim() } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(videoUrl !== undefined ? { videoUrl } : {}),
      ...(orderIndex !== undefined ? { orderIndex } : {}),
      ...(published !== undefined ? { published: Boolean(published) } : {}),
    },
    include: moduleItemsInclude,
  })
  return c.json(updated)
})

/**
 * DELETE /supervisor/modules/:id — cascades to its cards, links, files and
 * releases (each item's cover is cleaned up in the item delete path).
 */
supervisor.delete("/modules/:id", async (c) => {
  const id = c.req.param("id")

  // Item covers + uploaded links both live in R2 and the DB cascade would drop
  // the rows leaving the objects orphaned, so collect their keys first.
  const itemsWithCovers = await prisma.moduleItem.findMany({
    where: { moduleId: id, coverImageKey: { not: null } },
    select: { coverImageKey: true },
  })
  const stored = await prisma.moduleLink.findMany({
    where: { item: { moduleId: id }, storageKey: { not: null } },
    select: { storageKey: true },
  })

  await prisma.module.delete({ where: { id } })
  const keys = [
    ...itemsWithCovers.map((i) => i.coverImageKey!),
    ...stored.map((l) => l.storageKey!),
  ]
  await Promise.all(keys.map((k) => deleteFromR2(k).catch(() => {})))

  return c.json({ ok: true })
})

/* ── Cards inside a module ─────────────────────────────────────────────────── */

/**
 * Derived from the Prisma enum on purpose: this used to be a hand-written list
 * and it silently drifted when ENTREGA was added to the schema — `asKind` then
 * returned undefined, so creating fell back to RECURSO and editing ignored the
 * change, both without an error.
 */
const ITEM_KINDS = Object.values(ModuleItemKind)
type ItemKind = ModuleItemKind

/**
 * Kinds whose card points at a Test row: TEST is the test itself, DUPLA and
 * REGISTRO show the dupla partner's result for that same test.
 */
const TESTABLE_KINDS: ItemKind[] = ["TEST", "DUPLA", "REGISTRO"]

async function validTestId(raw: unknown): Promise<string | null> {
  if (typeof raw !== "string" || !raw) return null
  const test = await prisma.test.findUnique({ where: { id: raw }, select: { id: true } })
  return test?.id ?? null
}

function asKind(value: unknown): ItemKind | undefined {
  return ITEM_KINDS.includes(value as ItemKind) ? (value as ItemKind) : undefined
}

/** POST /supervisor/modules/:id/items */
supervisor.post("/modules/:id/items", async (c) => {
  const moduleId = c.req.param("id")
  const { title, description, kind, testId } = await c.req.json()

  const trimmed = String(title ?? "").trim()
  if (!trimmed) return c.json({ error: "El titulo no puede estar vacio" }, 400)

  const maxOrder = await prisma.moduleItem.aggregate({
    where: { moduleId },
    _max: { orderIndex: true },
  })

  // Absent kind defaults; a kind that was sent but is not valid is an error.
  const resolvedKind = kind === undefined ? ModuleItemKind.RECURSO : asKind(kind)
  if (!resolvedKind) return c.json({ error: `Tipo de ítem inválido: ${kind}` }, 400)
  const linkedTestId = TESTABLE_KINDS.includes(resolvedKind) ? await validTestId(testId) : null
  if (TESTABLE_KINDS.includes(resolvedKind) && !linkedTestId) {
    return c.json({ error: "Elegí un test válido para este ítem" }, 400)
  }

  const item = await prisma.moduleItem.create({
    data: {
      moduleId,
      title: trimmed,
      description: description ?? null,
      kind: resolvedKind,
      testId: linkedTestId,
      orderIndex: (maxOrder._max.orderIndex ?? -1) + 1,
    },
    include: {
      links: { orderBy: { orderIndex: "asc" } },
      test: { select: { id: true, type: true, title: true } },
    },
  })
  return c.json(item, 201)
})

/** PUT /supervisor/module-items/:itemId */
supervisor.put("/module-items/:itemId", async (c) => {
  const id = c.req.param("itemId")
  const { title, description, kind, orderIndex, testId } = await c.req.json()
  const parsedKind = kind === undefined ? undefined : asKind(kind)
  if (kind !== undefined && !parsedKind) {
    return c.json({ error: `Tipo de ítem inválido: ${kind}` }, 400)
  }

  // Keep kind and testId consistent: a TESTABLE_KINDS card must point at a
  // test, and a card that stops being one drops the link.
  let testPatch: { testId?: string | null } = {}
  if (parsedKind && TESTABLE_KINDS.includes(parsedKind)) {
    const linked = await validTestId(testId)
    if (!linked) return c.json({ error: "Elegí un test válido para este ítem" }, 400)
    testPatch = { testId: linked }
  } else if (parsedKind) {
    testPatch = { testId: null }
  }

  const item = await prisma.moduleItem.update({
    where: { id },
    data: {
      ...(title !== undefined ? { title: String(title).trim() } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(parsedKind ? { kind: parsedKind } : {}),
      ...(orderIndex !== undefined ? { orderIndex } : {}),
      ...testPatch,
    },
    include: {
      links: { orderBy: { orderIndex: "asc" } },
      test: { select: { id: true, type: true, title: true } },
    },
  })
  return c.json(item)
})

/** DELETE /supervisor/module-items/:itemId — cascades to its links (and their files) + cover. */
supervisor.delete("/module-items/:itemId", async (c) => {
  const itemId = c.req.param("itemId")

  // The DB cascade would drop the rows and leave the R2 objects orphaned.
  const item = await prisma.moduleItem.findUnique({
    where: { id: itemId },
    select: { coverImageKey: true },
  })
  const stored = await prisma.moduleLink.findMany({
    where: { itemId, storageKey: { not: null } },
    select: { storageKey: true },
  })

  await prisma.moduleItem.delete({ where: { id: itemId } })
  const keys = [
    ...(item?.coverImageKey ? [item.coverImageKey] : []),
    ...stored.map((l) => l.storageKey!),
  ]
  await Promise.all(keys.map((k) => deleteFromR2(k).catch(() => {})))

  return c.json({ ok: true })
})

/**
 * POST /supervisor/module-items/:itemId/cover — upload the item's cover image.
 * Multipart, field `file` (image only). Replaces/removes any previous cover.
 */
supervisor.post("/module-items/:itemId/cover", async (c) => {
  const itemId = c.req.param("itemId")
  const item = await prisma.moduleItem.findUnique({ where: { id: itemId } })
  if (!item) return c.json({ error: "Ítem no encontrado" }, 404)

  if (!isR2Configured()) {
    return c.json({ error: "La subida de imágenes no está configurada (falta CLOUDFLARE_R2_*)." }, 503)
  }

  const form = await c.req.formData()
  const file = form.get("file")
  if (!(file instanceof File)) return c.json({ error: "No se recibió ningún archivo" }, 400)
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) {
    return c.json({ error: "La portada debe ser una imagen (png, jpg, webp, gif)." }, 400)
  }
  if (file.size > COMMENT_IMAGE_MAX_BYTES) {
    return c.json({ error: "La portada supera el máximo permitido." }, 400)
  }

  const key = buildCommentImageKey(itemId, file.name)
  const buffer = Buffer.from(await file.arrayBuffer())
  let url: string
  try {
    url = await uploadToR2(key, buffer, file.type)
  } catch {
    return c.json({ error: "No se pudo subir la imagen. Revisá la configuración." }, 502)
  }

  const oldKey = item.coverImageKey
  const updated = await prisma.moduleItem.update({
    where: { id: itemId },
    data: { coverImageKey: key, coverImageUrl: url },
  })
  if (oldKey) await deleteFromR2(oldKey).catch(() => {})

  return c.json({ id: updated.id, coverImageUrl: updated.coverImageUrl })
})

/**
 * DELETE /supervisor/module-items/:itemId/cover — remove the item's cover and
 * delete its blob from R2.
 */
supervisor.delete("/module-items/:itemId/cover", async (c) => {
  const itemId = c.req.param("itemId")
  const item = await prisma.moduleItem.findUnique({
    where: { id: itemId },
    select: { coverImageKey: true },
  })
  if (!item) return c.json({ error: "Ítem no encontrado" }, 404)
  if (!item.coverImageKey) return c.json({ ok: true })

  await prisma.moduleItem.update({
    where: { id: itemId },
    data: { coverImageKey: null, coverImageUrl: null },
  })
  await deleteFromR2(item.coverImageKey).catch(() => {})
  return c.json({ ok: true })
})

/** PUT /supervisor/modules/:id/items/reorder — body: { ids: string[] } */
supervisor.put("/modules/:id/items/reorder", async (c) => {
  const moduleId = c.req.param("id")
  const { ids } = await c.req.json()
  if (!Array.isArray(ids)) return c.json({ error: "ids debe ser un array" }, 400)

  await prisma.$transaction(
    ids.map((id: string, i: number) =>
      prisma.moduleItem.updateMany({ where: { id, moduleId }, data: { orderIndex: i } })
    )
  )

  const items = await prisma.moduleItem.findMany({
    where: { moduleId },
    orderBy: { orderIndex: "asc" },
    include: {
      links: { orderBy: { orderIndex: "asc" } },
      test: { select: { id: true, type: true, title: true } },
    },
  })
  return c.json(items)
})

/* ── Links hanging off a card ──────────────────────────────────────────────── */

/** POST /supervisor/module-items/:itemId/links */
supervisor.post("/module-items/:itemId/links", async (c) => {
  const itemId = c.req.param("itemId")
  const { title, url } = await c.req.json()

  if (!isSafeUrl(url)) return c.json({ error: "El link debe empezar con http:// o https://" }, 400)
  const trimmedTitle = String(title ?? "").trim()

  const maxOrder = await prisma.moduleLink.aggregate({
    where: { itemId },
    _max: { orderIndex: true },
  })

  const link = await prisma.moduleLink.create({
    data: {
      itemId,
      title: trimmedTitle || url.trim(),
      url: url.trim(),
      orderIndex: (maxOrder._max.orderIndex ?? -1) + 1,
    },
  })
  return c.json(link, 201)
})

/** PUT /supervisor/module-links/:linkId */
supervisor.put("/module-links/:linkId", async (c) => {
  const id = c.req.param("linkId")
  const { title, url, orderIndex } = await c.req.json()

  if (url !== undefined && !isSafeUrl(url)) {
    return c.json({ error: "El link debe empezar con http:// o https://" }, 400)
  }

  const link = await prisma.moduleLink.update({
    where: { id },
    data: {
      ...(title !== undefined ? { title: String(title).trim() } : {}),
      ...(url !== undefined ? { url: String(url).trim() } : {}),
      ...(orderIndex !== undefined ? { orderIndex } : {}),
    },
  })
  return c.json(link)
})

/** DELETE /supervisor/module-links/:linkId — also removes the R2 object it owns. */
supervisor.delete("/module-links/:linkId", async (c) => {
  const id = c.req.param("linkId")
  const link = await prisma.moduleLink.findUnique({ where: { id } })
  if (!link) return c.json({ ok: true })

  await prisma.moduleLink.delete({ where: { id } })
  // Best effort: a leftover blob is harmless, a failed request is not.
  if (link.storageKey) await deleteFromR2(link.storageKey).catch(() => {})

  return c.json({ ok: true })
})

/**
 * POST /supervisor/module-items/:itemId/files
 * Upload a document as material. Multipart, field `file` (+ optional `title`).
 */
supervisor.post("/module-items/:itemId/files", async (c) => {
  const itemId = c.req.param("itemId")

  if (!isR2Configured()) {
    return c.json({ error: "La subida de archivos no está configurada (falta CLOUDFLARE_R2_*)." }, 503)
  }

  const item = await prisma.moduleItem.findUnique({ where: { id: itemId } })
  if (!item) return c.json({ error: "Ítem no encontrado" }, 404)

  const form = await c.req.formData()
  const file = form.get("file")
  if (!(file instanceof File)) return c.json({ error: "No se recibió ningún archivo" }, 400)

  const check = checkUpload(file.name, file.size)
  if (!check.ok) return c.json({ error: check.error }, 400)

  const key = buildObjectKey(itemId, file.name, check.extension)
  const buffer = Buffer.from(await file.arrayBuffer())

  let url: string
  try {
    // Store the MIME we derived from the extension, never the one the browser
    // claimed, so the bucket cannot be made to serve active content.
    url = await uploadToR2(key, buffer, check.mimeType)
  } catch {
    return c.json({ error: "No se pudo subir el archivo. Revisá la configuración de R2." }, 502)
  }

  const maxOrder = await prisma.moduleLink.aggregate({
    where: { itemId },
    _max: { orderIndex: true },
  })

  const title = String(form.get("title") ?? "").trim() || file.name

  const link = await prisma.moduleLink.create({
    data: {
      itemId,
      title,
      url,
      orderIndex: (maxOrder._max.orderIndex ?? -1) + 1,
      storageKey: key,
      mimeType: check.mimeType,
      sizeBytes: file.size,
    },
  })
  return c.json(link, 201)
})

/** GET /supervisor/upload-limits — so the UI can state what it accepts. */
supervisor.get("/upload-limits", (c) =>
  c.json({
    enabled: isR2Configured(),
    extensions: ALLOWED_EXTENSIONS,
    maxBytes: MAX_UPLOAD_BYTES,
  })
)

/* ─────────────────────────────────────────
   Module-item discussions — the supervisor joins the same thread the coaches see.
───────────────────────────────────────── */

/** GET /supervisor/module-item-comments/:itemId */
supervisor.get("/module-item-comments/:itemId", async (c) => {
  const comments = await prisma.moduleItemComment.findMany({
    where: { itemId: c.req.param("itemId") },
    include: { user: { select: { id: true, name: true, role: true } } },
    orderBy: { createdAt: "asc" },
  })
  return c.json(comments)
})

/** POST /supervisor/module-item-comments/:itemId — JSON { text } or multipart. */
supervisor.post("/module-item-comments/:itemId", async (c) => {
  const user = c.get("user")
  const itemId = c.req.param("itemId")

  const contentType = c.req.header("content-type") ?? ""
  let text = ""
  let imageUrl: string | null = null
  let imageKey: string | null = null

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData()
    text = String(form.get("text") ?? "").trim()
    const file = form.get("image")
    if (file instanceof File) {
      if (!isR2Configured()) {
        return c.json({ error: "La subida de imágenes no está configurada." }, 503)
      }
      if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) {
        return c.json({ error: "Solo se aceptan imágenes (png, jpg, webp, gif)." }, 400)
      }
      if (file.size > COMMENT_IMAGE_MAX_BYTES) {
        return c.json({ error: "La imagen supera el máximo permitido." }, 400)
      }
      const key = buildCommentImageKey(itemId, file.name)
      const buffer = Buffer.from(await file.arrayBuffer())
      try {
        imageUrl = await uploadToR2(key, buffer, file.type)
        imageKey = key
      } catch {
        return c.json({ error: "No se pudo subir la imagen. Revisá la configuración." }, 502)
      }
    }
  } else {
    const body = await c.req.json().catch(() => ({}))
    text = String(body.text ?? "").trim()
  }

  if (!text && !imageUrl) {
    return c.json({ error: "Escribí un comentario o adjuntá una imagen." }, 400)
  }

  const comment = await prisma.moduleItemComment.create({
    data: { itemId, userId: user.id, text, imageUrl, imageKey },
    include: { user: { select: { id: true, name: true, role: true } } },
  })
  return c.json(comment, 201)
})

/** DELETE /supervisor/module-item-comments/:itemId/:commentId — author or supervisor. */
supervisor.delete("/module-item-comments/:itemId/:commentId", async (c) => {
  const comment = await prisma.moduleItemComment.findFirst({
    where: { id: c.req.param("commentId"), itemId: c.req.param("itemId") },
  })
  if (!comment) return c.json({ error: "Not found" }, 404)

  await prisma.moduleItemComment.delete({ where: { id: comment.id } })
  if (comment.imageKey) deleteFromR2(comment.imageKey).catch(() => {})
  return c.json({ ok: true })
})

/** DELETE /supervisor/module-item-comments/:itemId — clear the whole discussion. */
supervisor.delete("/module-item-comments/:itemId", async (c) => {
  const itemId = c.req.param("itemId")
  const withImages = await prisma.moduleItemComment.findMany({
    where: { itemId, imageKey: { not: null } },
    select: { imageKey: true },
  })

  await prisma.moduleItemComment.deleteMany({ where: { itemId } })
  await Promise.all(withImages.map((c) => deleteFromR2(c.imageKey!).catch(() => {})))
  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Module releases — per-cohort visibility
───────────────────────────────────────── */

/**
 * GET /supervisor/cohorts/:id/releases
 * Every module with its release state for this cohort. A module with no row
 * yet comes back as released:false, so the UI can render the full grid.
 */
supervisor.get("/cohorts/:id/releases", async (c) => {
  const cohortId = c.req.param("id")

  const [modules, releases] = await Promise.all([
    prisma.module.findMany({
      orderBy: { orderIndex: "asc" },
      include: { _count: { select: { items: true } } },
    }),
    prisma.moduleRelease.findMany({ where: { cohortId } }),
  ])

  const byModule = new Map(releases.map((r) => [r.moduleId, r]))

  return c.json(
    modules.map((m) => ({
      moduleId: m.id,
      title: m.title,
      orderIndex: m.orderIndex,
      published: m.published,
      itemCount: m._count.items,
      released: byModule.get(m.id)?.released ?? false,
      availableFrom: byModule.get(m.id)?.availableFrom ?? null,
    }))
  )
})

/** PUT /supervisor/cohorts/:id/releases/:moduleId — body: { released?, availableFrom? } */
supervisor.put("/cohorts/:id/releases/:moduleId", async (c) => {
  const cohortId = c.req.param("id")
  const moduleId = c.req.param("moduleId")
  const { released, availableFrom } = await c.req.json()

  let from: Date | null | undefined
  if (availableFrom !== undefined) {
    if (availableFrom === null || availableFrom === "") {
      from = null
    } else {
      const parsed = new Date(availableFrom)
      if (Number.isNaN(parsed.getTime())) return c.json({ error: "Fecha invalida" }, 400)
      from = parsed
    }
  }

  const release = await prisma.moduleRelease.upsert({
    where: { moduleId_cohortId: { moduleId, cohortId } },
    update: {
      ...(released !== undefined ? { released: Boolean(released) } : {}),
      ...(from !== undefined ? { availableFrom: from } : {}),
    },
    create: {
      moduleId,
      cohortId,
      released: Boolean(released ?? false),
      availableFrom: from ?? null,
    },
  })
  return c.json(release)
})

/**
 * POST /supervisor/cohorts/:id/releases/copy — body: { fromCohortId }
 * Mirrors another cohort release state, so a new CIC does not have to be
 * ticked module by module.
 */
supervisor.post("/cohorts/:id/releases/copy", async (c) => {
  const cohortId = c.req.param("id")
  const { fromCohortId } = await c.req.json()

  if (!fromCohortId || fromCohortId === cohortId) {
    return c.json({ error: "Elegi un CIC de origen distinto" }, 400)
  }

  const source = await prisma.moduleRelease.findMany({ where: { cohortId: fromCohortId } })

  await prisma.$transaction(
    source.map((r) =>
      prisma.moduleRelease.upsert({
        where: { moduleId_cohortId: { moduleId: r.moduleId, cohortId } },
        update: { released: r.released, availableFrom: r.availableFrom },
        create: {
          moduleId: r.moduleId,
          cohortId,
          released: r.released,
          availableFrom: r.availableFrom,
        },
      })
    )
  )

  return c.json({ ok: true, copied: source.length })
})


/* ─────────────────────────────────────────
   Module progress
───────────────────────────────────────── */

/** GET /supervisor/module-progress */
supervisor.get("/module-progress", async (c) => {
  const totalStudents = await prisma.user.count({ where: { role: "STUDENT_COACH" } })

  const modules = await prisma.module.findMany({
    where: { published: true },
    orderBy: { orderIndex: "asc" },
    include: { _count: { select: { progress: true } } },
  })

  const result = modules.map((m) => ({
    id: m.id,
    title: m.title,
    completedCount: m._count.progress,
    percentage:
      totalStudents > 0
        ? Math.round((m._count.progress / totalStudents) * 100)
        : 0,
  }))

  return c.json(result)
})

/* ─────────────────────────────────────────
   Tests (shared listing)
───────────────────────────────────────── */

/** GET /supervisor/tests */
supervisor.get("/tests", async (c) => {
  const tests = await prisma.test.findMany({ orderBy: { orderIndex: "asc" } })
  return c.json(tests)
})

/* ─────────────────────────────────────────
   Coach tests — Gaby is the coaches' coach. Assignments live on each coach's
   coach-as-coachee Client (Client.userId === coach, owned by the supervisor).
───────────────────────────────────────── */

/** GET /supervisor/coaches/:userId/tests — the coach's own test assignments */
supervisor.get("/coaches/:userId/tests", async (c) => {
  const coachClient = await prisma.client.findUnique({
    where: { userId: c.req.param("userId") },
    include: {
      assignments: { include: { test: true, response: true }, orderBy: { assignedAt: "asc" } },
    },
  })
  return c.json(coachClient?.assignments ?? [])
})

/** POST /supervisor/coaches/:userId/assign — assign a test to a coach */
supervisor.post("/coaches/:userId/assign", async (c) => {
  const supervisorUser = c.get("user")
  const coachUserId = c.req.param("userId")
  const { testId } = await c.req.json()

  const coachClient = await prisma.client.findUnique({ where: { userId: coachUserId } })
  if (!coachClient) return c.json({ error: "El coach no tiene perfil de coachee" }, 404)

  const test = await prisma.test.findUnique({ where: { id: testId } })
  if (!test) return c.json({ error: "Test not assignable" }, 400)

  // Logged-in flow: no magic-link token; the coach takes it in their dashboard.
  const assignment = await prisma.testAssignment.upsert({
    where: { testId_clientId: { testId, clientId: coachClient.id } },
    update: { assignedBy: supervisorUser.id, accessRevokedAt: null },
    create: { testId, clientId: coachClient.id, assignedBy: supervisorUser.id },
    include: { test: true, response: true },
  })
  return c.json(assignment, 201)
})

/* ─────────────────────────────────────────
   Test access revocation — the supervisor can suspend a still-pending test
   (coachee magic-link or coach self-test) and re-open it later. Works on the
   assignment's own id, whatever the client owns it.
───────────────────────────────────────── */

/** POST /supervisor/assignments/:id/revoke — block access to a pending test. */
supervisor.post("/assignments/:id/revoke", async (c) => {
  const id = c.req.param("id")
  const assignment = await prisma.testAssignment.findUnique({ where: { id } })
  if (!assignment) return c.json({ error: "Asignación no encontrada" }, 404)
  if (assignment.completedAt) {
    return c.json({ error: "El test ya fue completado, no se puede revocar" }, 400)
  }
  const updated = await prisma.testAssignment.update({
    where: { id },
    data: { accessRevokedAt: new Date() },
    include: { test: true, client: true, response: true },
  })
  return c.json(updated)
})

/** POST /supervisor/assignments/:id/reopen — restore access to a revoked test. */
supervisor.post("/assignments/:id/reopen", async (c) => {
  const id = c.req.param("id")
  const assignment = await prisma.testAssignment.findUnique({ where: { id } })
  if (!assignment) return c.json({ error: "Asignación no encontrada" }, 404)
  const updated = await prisma.testAssignment.update({
    where: { id },
    data: { accessRevokedAt: null },
    include: { test: true, client: true, response: true },
  })
  return c.json(updated)
})

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const inviteLink = (token: string) =>
  `${process.env.FRONTEND_URL || "http://localhost:5173"}/invite/${token}`

/**
 * GET /supervisor/coaches — lightweight list for pickers (add-to-pool search,
 * etc). Only id/name/email, ordered by name; no counts or joins.
 */
supervisor.get("/coaches", async (c) => {
  const coaches = await prisma.user.findMany({
    where: { role: "STUDENT_COACH" },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  })
  return c.json(coaches)
})

/** POST /supervisor/coaches/invite — create a pending coach + invite link. */
supervisor.post("/coaches/invite", async (c) => {
  const supervisorUser = c.get("user")
  const { email: rawEmail, name, cohortId } = await c.req.json()
  const email = normalizeEmail(rawEmail)
  if (!email || !name) return c.json({ error: "Nombre y email requeridos" }, 400)

  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing) return c.json({ error: "Ya existe un usuario con ese email" }, 400)

  const inviteToken = randomBytes(32).toString("base64url")
  const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS)

  const coach = await prisma.user.create({
    data: { email, name, role: "STUDENT_COACH", password: null, inviteToken, inviteExpiresAt },
  })
  const cohort = cohortId ? await prisma.cohort.findUnique({ where: { id: cohortId } }) : null
  if (cohort) {
    await prisma.enrollment.create({ data: { userId: coach.id, cohortId: cohort.id } }).catch(() => {})
  }
  // Coach-as-coachee Client (so the coach can take tests later), owned by the supervisor.
  await prisma.client.create({
    data: { studentId: supervisorUser.id, userId: coach.id, name, email },
  })

  const link = inviteLink(inviteToken)
  sendCoachInviteEmail(email, name, link, cohort ? { kind: "cohort", name: cohort.name } : null).catch(() => {})
  return c.json({ coach: { id: coach.id, name, email }, link }, 201)
})

/** POST /supervisor/coaches/:userId/resend-invite — regenerate the link. */
supervisor.post("/coaches/:userId/resend-invite", async (c) => {
  const userId = c.req.param("userId")
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) return c.json({ error: "Not found" }, 404)
  if (user.password) return c.json({ error: "El coach ya está registrado" }, 400)

  const inviteToken = randomBytes(32).toString("base64url")
  await prisma.user.update({
    where: { id: userId },
    data: { inviteToken, inviteExpiresAt: new Date(Date.now() + INVITE_TTL_MS) },
  })
  const link = inviteLink(inviteToken)
  sendCoachInviteEmail(user.email, user.name, link).catch(() => {})
  return c.json({ link })
})

/** PUT /supervisor/responses/:assignmentId — supervisor edits any result. */
supervisor.put("/responses/:assignmentId", async (c) => {
  const id = c.req.param("assignmentId")
  const { responses } = await c.req.json()
  const existing = await prisma.testResponse.findUnique({ where: { assignmentId: id } })
  if (!existing) return c.json({ error: "Not found" }, 404)
  const updated = await prisma.testResponse.update({
    where: { assignmentId: id },
    data: { responses },
  })
  return c.json(updated)
})

/* ─────────────────────────────────────────
   Cohort roster helpers
───────────────────────────────────────── */

/**
 * GET /supervisor/cohorts/:id/emails
 * The enrolled coaches, ready to paste into a Zoom invite. Returns both the
 * list and a pre-joined string so the UI can just copy it.
 */
supervisor.get("/cohorts/:id/emails", async (c) => {
  const cohortId = c.req.param("id")

  const enrollments = await prisma.enrollment.findMany({
    where: { cohortId },
    include: { user: { select: { name: true, email: true, password: true } } },
    orderBy: { user: { name: "asc" } },
  })

  const people = enrollments.map((e) => ({
    name: e.user.name,
    email: e.user.email,
    // Invited but never finished registering — their inbox may not be watched.
    pending: e.user.password === null,
  }))

  return c.json({
    count: people.length,
    people,
    emails: people.map((p) => p.email).join(", "),
  })
})

/**
 * POST /supervisor/cohorts/:id/graduate — body: { poolId }
 *
 * Al cerrar un CIC, Gaby quiere pasar en bloque a todos sus alumnos al pool
 * de coaches certificados que elija. Reusa la misma semántica de enroll:
 * crea la membresía si falta y le avisa por mail al coach; a quienes ya
 * estaban en el pool, los saltea.
 */
supervisor.post("/cohorts/:id/graduate", async (c) => {
  const cohortId = c.req.param("id")
  const body = await c.req.json().catch(() => ({}))
  const poolId = typeof body.poolId === "string" ? body.poolId : ""
  if (!poolId) return c.json({ error: "poolId requerido" }, 400)

  const [cohort, pool] = await Promise.all([
    prisma.cohort.findUnique({ where: { id: cohortId } }),
    prisma.coachPool.findUnique({ where: { id: poolId } }),
  ])
  if (!cohort) return c.json({ error: "CIC no encontrado" }, 404)
  if (!pool) return c.json({ error: "Pool no encontrado" }, 404)

  const enrollments = await prisma.enrollment.findMany({
    where: { cohortId },
    include: { user: { select: { id: true, email: true, name: true } } },
  })

  const existing = await prisma.poolMembership.findMany({
    where: { poolId, userId: { in: enrollments.map((e) => e.user.id) } },
    select: { userId: true },
  })
  const alreadyMembers = new Set(existing.map((m) => m.userId))

  const toAdd = enrollments.filter((e) => !alreadyMembers.has(e.user.id))
  if (toAdd.length > 0) {
    await prisma.poolMembership.createMany({
      data: toAdd.map((e) => ({ userId: e.user.id, poolId })),
      skipDuplicates: true,
    })
    for (const e of toAdd) {
      sendPoolAddedEmail(e.user.email, e.user.name, pool.name).catch(() => {})
    }
  }

  return c.json({
    total: enrollments.length,
    added: toAdd.length,
    alreadyIn: alreadyMembers.size,
  })
})

/* ─────────────────────────────────────────
   Signup requests (public form -> supervisor approval)
───────────────────────────────────────── */

/** GET /supervisor/signups?status=PENDING */
supervisor.get("/signups", async (c) => {
  const status = c.req.query("status")
  const valid = ["PENDING", "APPROVED", "REJECTED"] as const
  const filter = valid.includes(status as (typeof valid)[number])
    ? (status as (typeof valid)[number])
    : undefined

  const signups = await prisma.signupRequest.findMany({
    where: filter ? { status: filter } : {},
    include: {
      cohort: { select: { id: true, name: true } },
      pool: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "desc" },
  })

  // Never ship the stored password hash to the browser.
  return c.json(signups.map(({ passwordHash, ...rest }) => rest))
})

/**
 * POST /supervisor/signups/:id/approve
 * Creates the real User from the request (reusing the password they chose, so
 * they can log in immediately), enrolls them, and gives them the
 * coach-as-coachee Client that the invite flow also creates.
 */
supervisor.post("/signups/:id/approve", async (c) => {
  const supervisorUser = c.get("user")
  const id = c.req.param("id")

  const signup = await prisma.signupRequest.findUnique({ where: { id } })
  if (!signup) return c.json({ error: "Solicitud no encontrada" }, 404)
  if (signup.status !== "PENDING") return c.json({ error: "La solicitud ya fue resuelta" }, 400)

  const clash = await prisma.user.findUnique({ where: { email: signup.email } })
  if (clash) return c.json({ error: "Ya existe un usuario con ese email" }, 400)

  const created = await prisma.$transaction(async (tx) => {
    const coach = await tx.user.create({
      data: {
        email: signup.email,
        name: signup.name,
        password: signup.passwordHash,
        role: "STUDENT_COACH",
        phone: signup.phone,
        especialidad: signup.especialidad,
      },
    })

    if (signup.cohortId) {
      await tx.enrollment.create({ data: { userId: coach.id, cohortId: signup.cohortId } })
    }
    if (signup.poolId) {
      await tx.poolMembership.create({ data: { userId: coach.id, poolId: signup.poolId } })
    }

    await tx.client.create({
      data: {
        studentId: supervisorUser.id,
        userId: coach.id,
        name: signup.name,
        email: signup.email,
      },
    })

    await tx.signupRequest.update({
      where: { id },
      data: { status: "APPROVED", reviewedAt: new Date(), reviewedById: supervisorUser.id },
    })

    return coach
  })

  sendSignupApprovedEmail(signup.email, signup.name).catch(() => {})

  return c.json({ ok: true, coach: { id: created.id, name: created.name, email: created.email } })
})

/** POST /supervisor/signups/:id/reject — body: { note? } */
supervisor.post("/signups/:id/reject", async (c) => {
  const supervisorUser = c.get("user")
  const id = c.req.param("id")
  const { note } = await c.req.json().catch(() => ({ note: undefined }))

  const signup = await prisma.signupRequest.findUnique({ where: { id } })
  if (!signup) return c.json({ error: "Solicitud no encontrada" }, 404)
  if (signup.status !== "PENDING") return c.json({ error: "La solicitud ya fue resuelta" }, 400)

  await prisma.signupRequest.update({
    where: { id },
    data: {
      status: "REJECTED",
      reviewedAt: new Date(),
      reviewedById: supervisorUser.id,
      reviewNote: note ? String(note).trim() : null,
    },
  })

  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Settings — configurable link lifetimes
───────────────────────────────────────── */

/** GET /supervisor/settings */
supervisor.get("/settings", async (c) => {
  return c.json(await getSettings())
})

/** PUT /supervisor/settings — body: { testCompleteDays?, testResultsDays?, signupLinkDays? } */
supervisor.put("/settings", async (c) => {
  const body = await c.req.json()
  const current = await getSettings()

  /** Keep the stored value when the field is absent from the request. */
  const flag = (raw: unknown, fallback: boolean) =>
    raw === undefined ? fallback : Boolean(raw)

  const data = {
    // 0 = ilimitado for the coachee-facing windows (the test's magic link and
    // the read-only results link). The signup link still needs a positive
    // lifetime because its row has a required `expiresAt`.
    testCompleteDays: clampDaysOrUnlimited(body.testCompleteDays ?? current.testCompleteDays, current.testCompleteDays),
    testResultsDays: clampDaysOrUnlimited(body.testResultsDays ?? current.testResultsDays, current.testResultsDays),
    signupLinkDays: clampDays(body.signupLinkDays ?? current.signupLinkDays, current.signupLinkDays),
    notifySignupRequest: flag(body.notifySignupRequest, current.notifySignupRequest),
    notifySupervisionRequest: flag(body.notifySupervisionRequest, current.notifySupervisionRequest),
    notifySubmission: flag(body.notifySubmission, current.notifySubmission),
    notifySessionRecorded: flag(body.notifySessionRecorded, current.notifySessionRecorded),
    // Optional second notification address; "" clears it.
    ...(body.notifySecondaryEmail !== undefined
      ? { notifySecondaryEmail: String(body.notifySecondaryEmail).trim() || null }
      : {}),
  }

  const row = await prisma.appSettings.upsert({
    where: { id: "singleton" },
    update: data,
    create: { id: "singleton", ...data },
  })

  return c.json({
    testCompleteDays: row.testCompleteDays,
    testResultsDays: row.testResultsDays,
    signupLinkDays: row.signupLinkDays,
    notifySignupRequest: row.notifySignupRequest,
    notifySupervisionRequest: row.notifySupervisionRequest,
    notifySubmission: row.notifySubmission,
    notifySessionRecorded: row.notifySessionRecorded,
    notifySecondaryEmail: row.notifySecondaryEmail,
  })
})

/** GET /supervisor/notify-recipient — where notifications actually land. */
supervisor.get("/notify-recipient", async (c) => {
  return c.json({ email: await supervisorRecipient(), overridden: Boolean(process.env.SUPERVISOR_NOTIFY_EMAIL) })
})

/* ─────────────────────────────────────────
   Signup links — expiring public invitations
───────────────────────────────────────── */

/** GET /supervisor/signup-links */
supervisor.get("/signup-links", async (c) => {
  const links = await prisma.signupLink.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      cohort: { select: { id: true, name: true } },
      pool: { select: { id: true, name: true } },
      _count: { select: { requests: true } },
    },
  })
  return c.json(links)
})

/** POST /supervisor/signup-links — body: { cohortId?, poolId?, days? } */
supervisor.post("/signup-links", async (c) => {
  const { cohortId, poolId, days } = await c.req.json().catch(() => ({}))
  if (cohortId && poolId) {
    return c.json({ error: "Un link no puede apuntar a un CIC y a un pool a la vez" }, 400)
  }
  const settings = await getSettings()
  const lifetime = clampDays(days ?? settings.signupLinkDays, settings.signupLinkDays)

  const link = await prisma.signupLink.create({
    data: {
      token: randomBytes(24).toString("base64url"),
      cohortId: cohortId || null,
      poolId: poolId || null,
      expiresAt: daysFromNow(lifetime),
    },
    include: {
      cohort: { select: { id: true, name: true } },
      pool: { select: { id: true, name: true } },
      _count: { select: { requests: true } },
    },
  })
  return c.json(link, 201)
})

/** POST /supervisor/signup-links/:id/disable — revoke before it expires. */
supervisor.post("/signup-links/:id/disable", async (c) => {
  const link = await prisma.signupLink.update({
    where: { id: c.req.param("id") },
    data: { disabled: true },
    include: {
      cohort: { select: { id: true, name: true } },
      pool: { select: { id: true, name: true } },
      _count: { select: { requests: true } },
    },
  })
  return c.json(link)
})

/** DELETE /supervisor/signup-links/:id */
supervisor.delete("/signup-links/:id", async (c) => {
  await prisma.signupLink.delete({ where: { id: c.req.param("id") } })
  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Entregas — what coaches hand in on ENTREGA cards
───────────────────────────────────────── */

/** GET /supervisor/submissions?status=pending|reviewed|all */
supervisor.get("/submissions", async (c) => {
  const status = c.req.query("status") ?? "pending"
  const where =
    status === "pending"
      ? { reviewedAt: null }
      : status === "reviewed"
        ? { reviewedAt: { not: null } }
        : {}

  const submissions = await prisma.moduleItemSubmission.findMany({
    where,
    orderBy: { submittedAt: "desc" },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          enrollments: { include: { cohort: { select: { id: true, name: true } } } },
        },
      },
      item: {
        select: { id: true, title: true, module: { select: { id: true, title: true } } },
      },
    },
  })

  return c.json(
    submissions.map((s) => ({
      id: s.id,
      text: s.text,
      submittedAt: s.submittedAt,
      feedback: s.feedback,
      reviewedAt: s.reviewedAt,
      // Set = corrected after a devolución, so this pending row is a re-review.
      editedAt: s.editedAt,
      coach: { id: s.user.id, name: s.user.name, email: s.user.email },
      // A coach can be in more than one CIC; show them all rather than guessing.
      cohorts: s.user.enrollments.map((e) => e.cohort.name),
      item: { id: s.item.id, title: s.item.title },
      module: { id: s.item.module.id, title: s.item.module.title },
    }))
  )
})

/** POST /supervisor/submissions/:id/review — body: { feedback }. Editable after the fact. */
supervisor.post("/submissions/:id/review", async (c) => {
  const user = c.get("user")
  const id = c.req.param("id")
  const { feedback } = await c.req.json().catch(() => ({}))

  const clean = String(feedback ?? "").trim()
  if (!clean) return c.json({ error: "Escribí la devolución" }, 400)

  const existing = await prisma.moduleItemSubmission.findUnique({ where: { id } })
  const alreadyReviewed = Boolean(existing?.reviewedAt)

  const submission = await prisma.moduleItemSubmission.update({
    where: { id },
    data: {
      feedback: clean,
      reviewedById: user.id,
      reviewedAt: alreadyReviewed ? existing!.reviewedAt : new Date(),
    },
    include: { user: { select: { email: true } }, item: { select: { title: true } } },
  })

  // Only notify the first time, so fixing a typo doesn't re-spam the coach.
  if (!alreadyReviewed) {
    sendSubmissionReviewedEmail(submission.user.email, submission.item.title, clean).catch(() => {})
  }

  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Practice records — sessions coaches ran on each other
───────────────────────────────────────── */

/** GET /supervisor/practice-records?status=pending|reviewed|all */
supervisor.get("/practice-records", async (c) => {
  const status = c.req.query("status") ?? "pending"
  const where =
    status === "pending"
      ? { reviewedAt: null }
      : status === "reviewed"
        ? { reviewedAt: { not: null } }
        : {}

  const records = await prisma.practiceRecord.findMany({
    where,
    orderBy: { submittedAt: "desc" },
    include: {
      coach: {
        select: {
          id: true,
          name: true,
          email: true,
          enrollments: { include: { cohort: { select: { name: true } } } },
        },
      },
      coachee: { select: { id: true, name: true } },
      item: {
        select: {
          id: true,
          title: true,
          module: { select: { id: true, title: true } },
          test: { select: { type: true, title: true } },
        },
      },
    },
  })

  return c.json(
    records.map((r) => ({
      id: r.id,
      coach: { id: r.coach.id, name: r.coach.name, email: r.coach.email },
      coachee: r.coachee,
      cohorts: r.coach.enrollments.map((e) => e.cohort.name),
      item: { id: r.item.id, title: r.item.title },
      module: { id: r.item.module.id, title: r.item.module.title },
      // The test the session was run on — shown in the row's subtitle.
      test: r.item.test,
      sessionDate: r.sessionDate,
      mainOutputs: r.mainOutputs,
      toolsAndResults: r.toolsAndResults,
      conclusions: r.conclusions,
      submittedAt: r.submittedAt,
      feedback: r.feedback,
      reviewedAt: r.reviewedAt,
      // Set = the coach used their one post-review correction, so a pending row
      // here is a SECOND devolución on text that was already reviewed once.
      editedAt: r.editedAt,
    }))
  )
})

/**
 * GET /supervisor/practice-records/:id/partner-test
 * The interviewed dupla's own result for the card's test — it goes at the top
 * of the registro's PDF. `{ completed: false }` when the card has no test or
 * the dupla has not completed it.
 */
supervisor.get("/practice-records/:id/partner-test", async (c) => {
  const record = await prisma.practiceRecord.findUnique({
    where: { id: c.req.param("id") },
    select: { coacheeId: true, item: { select: { testId: true } } },
  })
  if (!record) return c.json({ error: "Registro no encontrado" }, 404)
  if (!record.item.testId) return c.json({ completed: false })

  const result = await latestCoachTestResult(record.coacheeId, record.item.testId)
  return c.json(result ? { completed: true, ...result } : { completed: false })
})

/** POST /supervisor/practice-records/:id/review — body: { feedback }. Editable after the fact. */
supervisor.post("/practice-records/:id/review", async (c) => {
  const user = c.get("user")
  const id = c.req.param("id")
  const { feedback } = await c.req.json().catch(() => ({}))

  const clean = String(feedback ?? "").trim()
  if (!clean) return c.json({ error: "Escribí la devolución" }, 400)

  const existing = await prisma.practiceRecord.findUnique({ where: { id } })
  const alreadyReviewed = Boolean(existing?.reviewedAt)

  const record = await prisma.practiceRecord.update({
    where: { id },
    data: {
      feedback: clean,
      reviewedById: user.id,
      reviewedAt: alreadyReviewed ? existing!.reviewedAt : new Date(),
    },
    include: { coach: { select: { email: true } }, item: { select: { title: true } } },
  })

  // Only notify the first time, so fixing a typo doesn't re-spam the coach.
  if (!alreadyReviewed) {
    sendSubmissionReviewedEmail(record.coach.email, record.item.title, clean).catch(() => {})
  }

  return c.json({ ok: true })
})

/* ─────────────────────────────────────────
   Supervisor's own linked coach identity — lets her preview a CIC exactly as
   an enrolled coach sees it, switching accounts from the profile menu (no
   separate password: POST /auth/switch reuses the already-authenticated
   session). See User.linkedUserId.
───────────────────────────────────────── */

function serializeLinkedCoach(coach: {
  id: string
  email: string
  name: string
  enrollments: { cohort: { id: string; name: string } }[]
}) {
  return {
    id: coach.id,
    email: coach.email,
    name: coach.name,
    cohorts: coach.enrollments.map((e) => e.cohort),
  }
}

/** GET /supervisor/me/coach — the supervisor's linked coach identity, if any. */
supervisor.get("/me/coach", async (c) => {
  const user = c.get("user")
  const me = await prisma.user.findUnique({ where: { id: user.id }, select: { linkedUserId: true } })
  if (!me?.linkedUserId) return c.json({ coach: null })

  const coach = await prisma.user.findUnique({
    where: { id: me.linkedUserId },
    include: { enrollments: { include: { cohort: { select: { id: true, name: true } } } } },
  })
  return c.json({ coach: coach ? serializeLinkedCoach(coach) : null })
})

/**
 * POST /supervisor/me/coach — body: { cohortId }
 * Creates the linked coach identity on first call, then just enrolls it in
 * another CIC on later calls (idempotent either way).
 */
supervisor.post("/me/coach", async (c) => {
  const user = c.get("user")
  const { cohortId } = await c.req.json().catch(() => ({}))
  if (!cohortId) return c.json({ error: "Elegí un CIC" }, 400)

  const cohort = await prisma.cohort.findUnique({ where: { id: cohortId } })
  if (!cohort) return c.json({ error: "CIC inválido" }, 400)

  const me = await prisma.user.findUnique({ where: { id: user.id } })
  if (!me) return c.json({ error: "Not found" }, 404)

  let coachId = me.linkedUserId
  if (!coachId) {
    // Derive a unique coach-identity email from the supervisor's own address
    // (works out of the box with any provider that supports +tag addressing).
    const [localPart, domain] = me.email.split("@")
    let email = `${localPart}+coach@${domain}`
    let n = 1
    while (await prisma.user.findUnique({ where: { email } })) {
      n += 1
      email = `${localPart}+coach${n}@${domain}`
    }

    const coach = await prisma.user.create({
      data: {
        email,
        name: me.name,
        role: "STUDENT_COACH",
        // Never logged into directly — only reached via POST /auth/switch.
        password: await bcrypt.hash(randomBytes(24).toString("base64url"), 12),
        linkedUserId: me.id,
      },
    })
    await prisma.user.update({ where: { id: me.id }, data: { linkedUserId: coach.id } })
    coachId = coach.id
  }

  await prisma.enrollment.upsert({
    where: { userId_cohortId: { userId: coachId, cohortId } },
    update: {},
    create: { userId: coachId, cohortId },
  })

  const coach = await prisma.user.findUnique({
    where: { id: coachId },
    include: { enrollments: { include: { cohort: { select: { id: true, name: true } } } } },
  })
  return c.json({ coach: serializeLinkedCoach(coach!) }, 201)
})

export default supervisor
