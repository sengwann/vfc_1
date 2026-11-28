"use server";

import { revalidatePath } from "next/cache";
import { AuditActionType, UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuthenticatedUserWithIdentity } from "@/lib/auth/guards";
import {
  consumeThrottleAttempt,
  getThrottleSecret,
  hashThrottleKey,
  IDENTIFIER_IP_POLICY,
  resetThrottle,
} from "@/lib/auth/login-throttle";
import { verifyPassword } from "@/lib/auth/password";
import { AuditEntityType, createAuditLog } from "@/lib/audit";
import { guardVillageWrite } from "@/lib/authz/village";
import { withSerializableRetry } from "@/lib/db/transaction";
import {
  VILLAGE_READ_ONLY_CODE,
  VILLAGE_READ_ONLY_MESSAGE,
  type VillageReadOnlyCode,
} from "@/features/village-deactivation/lib/village-deactivation-rules";
import {
  getUserIdentifierViolation,
  isUniqueViolation,
} from "@/lib/db/unique-violation";
import {
  validateProfileInput,
  type ProfileField,
} from "../lib/settings-validators";

export type UpdateProfileActionResult =
  | { success: true }
  | {
      success: false;
      formError?: string;
      /** Set when the village is read-only (approved deactivation). */
      code?: VillageReadOnlyCode;
      fieldErrors?: Partial<Record<ProfileField, string>>;
    };

const STEP_UP_SCOPE = "PROFILE_STEPUP_ACCOUNT";

// The rescue CLI trims and lowercases --email before its exact lookup.
function isCliRescueEmail(email: string | null): boolean {
  return Boolean(email && email.trim().toLowerCase() === email);
}

export async function updateProfileAction(
  formData: FormData,
): Promise<UpdateProfileActionResult> {
  const { user, identity } = await requireAuthenticatedUserWithIdentity();
  const validation = validateProfileInput(formData);
  if (!validation.ok) {
    return {
      success: false,
      fieldErrors: validation.fieldErrors,
      formError: validation.formError,
    };
  }

  const { name, email, phone, dateOfBirth } = validation.data;

  const failed = {
    success: false,
    formError: "Unable to update profile. Please try again.",
  } as const;
  let stepUpKey: string | undefined;

  try {
    const snapshot = await prisma.user.findUnique({
      where: { id: user.id },
      select: { email: true, phone: true, sessionVersion: true, passwordHash: true },
    });
    if (!snapshot || snapshot.sessionVersion !== identity.sessionVersion) return failed;

    const identifiersChanged = email !== snapshot.email || phone !== snapshot.phone;
    if (identifiersChanged) {
      const password = formData.get("currentPassword");
      if (typeof password !== "string" || !password || password.length > 200) {
        return {
          success: false,
          fieldErrors: {
            currentPassword: "Enter your current password to change your email or phone.",
          },
        };
      }

      // A separate account bucket limits guesses even if the client changes IP.
      stepUpKey = hashThrottleKey(getThrottleSecret(), STEP_UP_SCOPE, `user:${user.id}`);
      const throttle = await consumeThrottleAttempt(prisma, STEP_UP_SCOPE, stepUpKey, IDENTIFIER_IP_POLICY);
      if (throttle.blocked) {
        return {
          success: false,
          fieldErrors: { currentPassword: "Too many password attempts. Try again later." },
        };
      }
      if (!(await verifyPassword(password, snapshot.passwordHash))) {
        return {
          success: false,
          fieldErrors: { currentPassword: "Current password is incorrect." },
        };
      }
    }

    const removesAdminEmail =
      user.role === UserRole.SYSTEM_ADMIN &&
      user.villageId === null &&
      isCliRescueEmail(snapshot.email) &&
      email === null;

    const result = await withSerializableRetry(() => prisma.$transaction(async (tx) => {
      // Village-scoped profile edits are blocked while the village is
      // read-only. Only that reason blocks here: other reasons keep the
      // existing behavior, and password, language and sign-out are separate
      // actions that stay available. System Admins have no village.
      if (user.villageId) {
        const guard = await guardVillageWrite(tx, user.villageId);

        if (!guard.ok && guard.reason === "VILLAGE_READ_ONLY") {
          return {
            success: false,
            formError: VILLAGE_READ_ONLY_MESSAGE,
            code: VILLAGE_READ_ONLY_CODE,
          } as const;
        }
      }

      // Check rescue availability in the same Serializable transaction as
      // the removal. Two admins cannot each count the other's old email.
      if (removesAdminEmail) {
        const otherAdmins = await tx.user.findMany({
          where: {
            role: UserRole.SYSTEM_ADMIN,
            villageId: null,
            id: { not: user.id },
            email: { not: null },
          },
          select: { email: true },
        });
        if (!otherAdmins.some((admin) => isCliRescueEmail(admin.email))) {
          return {
            success: false,
            fieldErrors: { email: "Keep an email address for System Admin password recovery." },
          } as const;
        }
      }

      const updated = await tx.user.updateMany({
        where: {
          id: identity.userId,
          sessionVersion: identity.sessionVersion,
          role: user.role,
          villageId: user.villageId,
          mustChangePassword: false,
          email: snapshot.email,
          phone: snapshot.phone,
          ...(identifiersChanged ? { passwordHash: snapshot.passwordHash } : {}),
        },
        data: { name, email, phone, dateOfBirth },
      });
      if (updated.count !== 1) return failed;

      await createAuditLog(tx, {
        actionType: AuditActionType.UPDATE,
        entityType: AuditEntityType.USER,
        entityId: user.id,
        villageId: user.villageId ?? null,
        actorUserId: user.id,
        metadata: { name, email, phone },
      });
      return { success: true } as const;
    }, { isolationLevel: removesAdminEmail ? "Serializable" : "ReadCommitted" }));
    if (!result.success) return result;
  } catch (error) {
    // Email and phone are unique per village, so "in use" means in use inside
    // this account's own village (or among administrators for an admin).
    if (isUniqueViolation(error)) {
      const field = getUserIdentifierViolation(error);
      if (field === "email") {
        return {
          success: false,
          fieldErrors: { email: "This email is already in use." },
        };
      }
      if (field === "phone") {
        return {
          success: false,
          fieldErrors: { phone: "This phone number is already in use." },
        };
      }
    }
    return failed;
  }

  if (stepUpKey) {
    await resetThrottle(prisma, STEP_UP_SCOPE, stepUpKey).catch(() => {
      // The counter expires even if this cleanup fails.
    });
  }
  revalidatePath("/settings");
  return { success: true };
}
