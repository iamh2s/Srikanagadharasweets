import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { getAuth } from 'firebase-admin/auth'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { adminMappingStatus, firebaseAdminApp } from './infrastructure/firebaseIdentity.js'
import { diagnosticErrorCode } from './security/authDiagnostics.js'

type Stage = 'configuration' | 'adc_file' | 'adc_initialize' | 'adc_access_token' | 'firebase_user_lookup' | 'admin_otp_configuration' | 'postgres_admin_mapping'
let stage: Stage = 'configuration'

function report(ok: boolean, code: string) {
  const entry = JSON.stringify({ event: 'firebase_admin_check', ok, stage, code })
  if (ok) console.info(entry)
  else console.error(entry)
}

async function check() {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim()
  const ownerUid = process.env.SUPER_ADMIN_UID?.trim()
  const webProject = process.env.VITE_FIREBASE_PROJECT_ID?.trim()
  if (!projectId || !ownerUid || ownerUid.length > 128 || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    report(false, 'CONFIGURATION_INVALID')
    return false
  }
  if (webProject && webProject !== projectId) {
    report(false, 'PROJECT_MISMATCH')
    return false
  }
  const adcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS
  if (adcPath) {
    stage = 'adc_file'
    await access(adcPath, constants.R_OK)
  }
  stage = 'adc_initialize'
  const app = firebaseAdminApp(projectId)
  stage = 'adc_access_token'
  if (!app.options.credential) {
    report(false, 'ADC_UNAVAILABLE')
    return false
  }
  await app.options.credential.getAccessToken()
  stage = 'firebase_user_lookup'
  const owner = await getAuth(app).getUser(ownerUid)
  if (owner.disabled || !owner.emailVerified || !owner.providerData.some(provider => provider.providerId === 'google.com')) {
    report(false, 'ADMIN_IDENTITY_UNAVAILABLE')
    return false
  }
  report(true, 'OK')
  if (!process.argv.includes('--check-admin-access')) return true

  stage = 'admin_otp_configuration'
  const otp = Boolean(process.env.ADMIN_OTP_EMAIL && process.env.ADMIN_OTP_SENDER &&
    process.env.ADMIN_OTP_BREVO_API_KEY && process.env.ADMIN_OTP_HMAC_KEY)
  report(otp, otp ? 'OTP_SETTINGS_PRESENT' : 'OTP_SETTINGS_MISSING')

  stage = 'postgres_admin_mapping'
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    report(false, 'DATABASE_URL_MISSING')
    return false
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 2500, query_timeout: 3500 }) })
  try {
    const status = await adminMappingStatus(db, ownerUid, ownerUid)
    report(status === 'active', status === 'active' ? 'ADMINISTRATOR_ACTIVE' : status.toUpperCase())
    return otp && status === 'active'
  } finally {
    await db.$disconnect()
  }
}

const timeout = setTimeout(() => {
  report(false, 'TIMEOUT')
  process.exit(1)
}, 15_000)
void check().then(ok => { if (!ok) process.exitCode = 1 })
  .catch(error => { report(false, diagnosticErrorCode(error)); process.exitCode = 1 })
  .finally(() => clearTimeout(timeout))
