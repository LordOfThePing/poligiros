import { Resend } from "resend"

const resend = new Resend(process.env.RESEND_API_KEY)

/**
 * Sender address. Configurable because the domain has to be VERIFIED in Resend
 * (SPF/DKIM records on its DNS) — without that, Resend rejects the send. Being
 * able to point this at a domain whose DNS you control avoids a code change.
 */
const FROM = process.env.EMAIL_FROM || "Poligiros <notificaciones@mail.flynnpedroa.engineer>"
const APP_URL = process.env.FRONTEND_URL || "http://localhost:5173"

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/**
 * Single exit point for every email.
 *
 * Callers are fire-and-forget on purpose (a failed notification must never break
 * the request that triggered it), but swallowing the error silently meant a
 * misconfigured key or an unverified domain looked exactly like "everything is
 * fine". This logs instead, so the container output says what happened.
 */
async function send(
  to: string,
  subject: string,
  html: string,
  bcc?: string | string[]
): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) {
    console.warn(`[email] RESEND_API_KEY sin configurar — no se envió "${subject}" a ${to}`)
    return false
  }

  const bccList = Array.isArray(bcc) ? bcc.filter(Boolean) : bcc ? [bcc] : []

  try {
    const { error } = await resend.emails.send({
      from: FROM,
      to,
      subject,
      html,
      ...(bccList.length ? { bcc: bccList } : {}),
    })
    if (error) {
      console.error(`[email] Resend rechazó "${subject}" a ${to}:`, error.message)
      return false
    }
    return true
  } catch (e) {
    console.error(`[email] Falló el envío de "${subject}" a ${to}:`, e)
    return false
  }
}

export async function sendSupervisionSubmittedEmail(
  supervisorEmail: string,
  studentName: string,
  clientName: string,
  testName: string,
  bcc?: string | string[]
) {
  await send(supervisorEmail, `Nueva supervisión de ${studentName}`, `
      <p>Hola Gaby,</p>
      <p><strong>${studentName}</strong> envió el test <strong>${testName}</strong> de su cliente <strong>${clientName}</strong> para supervisión.</p>
      <p><a href="${APP_URL}/supervisor/supervision">Ver pendientes →</a></p>
    `, bcc)
}

export async function sendSupervisionReviewedEmail(
  studentEmail: string,
  clientName: string,
  testName: string,
  supervisorNotes: string
) {
  await send(studentEmail, `Supervisión revisada: ${testName} de ${clientName}`, `
      <p>Hola,</p>
      <p>Gaby revisó el test <strong>${testName}</strong> de tu cliente <strong>${clientName}</strong>.</p>
      ${supervisorNotes ? `<p><strong>Feedback:</strong> ${supervisorNotes}</p>` : ""}
      <p><a href="${APP_URL}/student/supervision">Ver historial →</a></p>
    `)
}

/**
 * `group` distinguishes the invitations that share this mail: joining the
 * certification (a CIC) and being added to a group of already certified
 * coaches (a pool), which is not a course and has no classes.
 */
export async function sendCoachInviteEmail(
  coachEmail: string,
  name: string,
  link: string,
  group?: { kind: "pool" | "cohort"; name: string } | null
) {
  await send(coachEmail, "Te invitaron a Poligiros", `
      <p>Hola ${name || ""},</p>
      <p>${
        group?.kind === "pool"
          ? `Gaby te sumó a <strong>${group.name}</strong>, el grupo de coaches certificados de Poligiros.`
          : group?.kind === "cohort"
            ? `Gaby te inscribió en <strong>${group.name}</strong>, la Certificación en Coaching de Carrera y Bienestar Laboral de Poligiros.`
            : "Gaby te invitó a sumarte a su programa de coaching en Poligiros."
      }</p>
      <p>Completá tu registro desde este enlace: <a href="${link}">${link}</a></p>
      <p>El enlace vence en 7 días.</p>
    `)
}

/** Sent when an existing coach is added to a pool — they already have a login. */
export async function sendPoolAddedEmail(coachEmail: string, name: string, poolName: string) {
  await send(coachEmail, `Te sumaron a ${poolName}`, `
      <p>Hola ${name || ""},</p>
      <p>Gaby te sumó a <strong>${poolName}</strong>, el grupo de coaches certificados de Poligiros.</p>
      <p>Desde ahí podés cargar a tus coachees y tomarles los tests habilitados.</p>
      <p><a href="${APP_URL}/login">Ingresar →</a></p>
    `)
}

/** Sent when an existing coach is enrolled in a CIC — they already have a login. */
export async function sendCohortAddedEmail(coachEmail: string, name: string, cohortName: string) {
  await send(coachEmail, `Te inscribieron en ${cohortName}`, `
      <p>Hola ${name || ""},</p>
      <p>Gaby te inscribió en <strong>${cohortName}</strong>. Las clases aparecen en Mi Programa a medida que se liberan.</p>
      <p><a href="${APP_URL}/login">Ingresar →</a></p>
    `)
}

export async function sendTestCompletedToCoach(
  coachEmail: string,
  coachName: string,
  clientName: string,
  testName: string
) {
  await send(coachEmail, `${clientName} completó ${testName}`, `
      <p>Hola ${coachName || ""},</p>
      <p>Tu coachee <strong>${clientName}</strong> acaba de completar el ejercicio <strong>${testName}</strong>.</p>
      <p><a href="${APP_URL}/student/my-tests">Ver mis tests →</a></p>
    `)
}

/**
 * Sent to the coachee when their coach assigns (or re-sends) a test. The magic
 * link IS the credential — a coachee has no login — so this mail is the only
 * way it reaches them unless the coach copies it by hand.
 */
export async function sendTestAssignedToClient(
  clientEmail: string,
  clientName: string,
  coachName: string,
  testName: string,
  testConsigna: string,
  magicLink: string,
  completeBy: Date | null
): Promise<boolean> {
  const deadlineLine = completeBy
    ? `<p>Tenés tiempo hasta el <strong>${completeBy.toLocaleDateString("es-AR", {
        day: "numeric",
        month: "long",
        year: "numeric",
      })}</strong>.</p>`
    : `<p>El enlace no tiene fecha de vencimiento.</p>`
  const consignaBlock = testConsigna?.trim()
    ? `<p><strong>De qué se trata:</strong></p><p>${escapeHtml(testConsigna).replace(/\n+/g, "</p><p>")}</p>`
    : ""
  return send(clientEmail, `${coachName} te compartió: ${testName}`, `
      <p>Hola ${clientName || ""},</p>
      <p><strong>${coachName}</strong> te compartió el ejercicio <strong>${testName}</strong> para que lo completes antes de su sesión.</p>
      ${consignaBlock}
      <p>Entrá desde este enlace — es personal, no hace falta usuario ni contraseña:</p>
      <p><a href="${magicLink}">${magicLink}</a></p>
      ${deadlineLine}
    `)
}

export async function sendTestCompletedToClient(
  clientEmail: string,
  clientName: string,
  testName: string,
  magicLink: string
) {
  await send(clientEmail, `Completaste ${testName}`, `
      <p>Hola ${clientName || ""},</p>
      <p>¡Bien hecho! Completaste el ejercicio <strong>${testName}</strong>.</p>
      <p>Podés ver tus resultados en cualquier momento desde este enlace:</p>
      <p><a href="${magicLink}">${magicLink}</a></p>
    `)
}

export async function sendSessionRecordedEmail(
  supervisorEmail: string,
  studentName: string,
  clientName: string,
  sessionNum: number,
  bcc?: string | string[]
) {
  await send(supervisorEmail, `Nuevo registro de sesión de ${studentName}`, `
      <p>Hola Gaby,</p>
      <p><strong>${studentName}</strong> registró la sesión #${sessionNum} con su cliente <strong>${clientName}</strong>.</p>
      <p><a href="${APP_URL}/supervisor/registros">Ver registros →</a></p>
    `, bcc)
}

/** Sent when the supervisor approves a public signup — the coach can log in already. */
export async function sendSignupApprovedEmail(coachEmail: string, name: string) {
  await send(coachEmail, "Tu inscripción al CIC fue aprobada", `
      <p>Hola ${name},</p>
      <p>Tu inscripción a la <strong>Certificación en Coaching de Carrera y Bienestar Laboral</strong> fue aprobada.</p>
      <p>Ya podés ingresar con el email y la contraseña que elegiste al inscribirte.</p>
      <p><a href="${APP_URL}/login">Ingresar →</a></p>
    `)
}

/** Sent to the supervisor when somebody applies through the public link. */
export async function sendSignupReceivedEmail(
  supervisorEmail: string,
  name: string,
  email: string,
  cohortName: string | null,
  bcc?: string | string[]
) {
  await send(supervisorEmail, `Nueva inscripción: ${name}`, `
      <p>Hola Gaby,</p>
      <p><strong>${name}</strong> (${email}) se inscribió${cohortName ? ` a <strong>${cohortName}</strong>` : ""} y está esperando aprobación.</p>
      <p><a href="${APP_URL}/supervisor/inscripciones">Ver solicitudes →</a></p>
    `, bcc)
}

/** Sent to the supervisor when a coach hands in an ENTREGA card. */
export async function sendSubmissionReceivedEmail(
  supervisorEmail: string,
  coachName: string,
  moduleTitle: string,
  itemTitle: string,
  bcc?: string | string[]
) {
  await send(supervisorEmail, `Nueva entrega de ${coachName}`, `
      <p>Hola Gaby,</p>
      <p><strong>${coachName}</strong> entregó <strong>${itemTitle}</strong> de ${moduleTitle}.</p>
      <p><a href="${APP_URL}/supervisor/entregas">Ver entregas →</a></p>
    `, bcc)
}

/** Sent to the coach when the supervisor reviews their submission. */
export async function sendSubmissionReviewedEmail(
  coachEmail: string,
  itemTitle: string,
  feedback: string
) {
  await send(coachEmail, `Gaby devolvió tu entrega: ${itemTitle}`, `
      <p>Hola,</p>
      <p>Gaby revisó tu entrega de <strong>${itemTitle}</strong>.</p>
      ${feedback ? `<p><strong>Devolución:</strong> ${feedback}</p>` : ""}
      <p><a href="${APP_URL}/student/programa">Ver en Mi Programa →</a></p>
    `)
}

/** Single-use link to choose a new password, from the login page or Configuración. */
export async function sendPasswordLinkEmail(email: string, name: string, link: string) {
  await send(email, "Cambiá tu contraseña de Poligiros", `
      <p>Hola ${name || ""},</p>
      <p>Recibimos un pedido para cambiar la contraseña de tu cuenta de Poligiros.</p>
      <p><a href="${link}">Elegir una contraseña nueva →</a></p>
      <p>El enlace vence en 1 hora y se puede usar una sola vez.</p>
      <p>Si no lo pediste, ignorá este mail: tu contraseña sigue siendo la misma.</p>
    `)
}

/**
 * Sent to a coach after Gaby resets their password. They log in with the
 * temporary password and are forced to pick a new one right away.
 */
export async function sendCoachPasswordResetEmail(coachEmail: string, tempPassword: string) {
  await resend.emails.send({
    from: FROM,
    to: coachEmail,
    subject: "Tu contraseña de Poligiros fue restablecida",
    html: `
      <p>Hola,</p>
      <p>Gaby restableció tu contraseña de Poligiros. Tu contraseña anterior ya no funciona.</p>
      <p>Para volver a entrar:</p>
      <ol>
        <li>Abrí <a href="${APP_URL}/login?email=${encodeURIComponent(coachEmail)}">el inicio de sesión</a>.</li>
        <li>Ingresá con tu email <strong>${coachEmail}</strong> y esta contraseña temporal
          (copiala tal cual, respeta mayúsculas y minúsculas):
          <p style="font-size:18px;font-weight:600;font-family:monospace">${tempPassword}</p>
        </li>
        <li>Apenas entres te vamos a pedir que elijas una contraseña nueva. Esa es la que vas a usar de ahora en adelante.</li>
      </ol>
      <p>Si no pediste este cambio, escribile a Gaby.</p>
    `,
  })
}
