import type { WorkspaceCategory } from '../types/continuum';

export interface ValidationResult {
  valid: boolean;
  errors: Record<string, string>;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const VALID_CATEGORIES: ReadonlySet<string> = new Set<WorkspaceCategory>([
  'Engineering',
  'Product',
  'Research',
  'Operations',
  'Design',
]);

export function validateLoginInput(email: string, password: string): ValidationResult {
  const errors: Record<string, string> = {};
  const trimmedEmail = email.trim();

  if (!trimmedEmail) {
    errors.email = 'Email address is required.';
  } else if (!EMAIL_REGEX.test(trimmedEmail)) {
    errors.email = 'Enter a valid email address.';
  }

  if (!password) {
    errors.password = 'Password is required.';
  } else if (password.length < 6) {
    errors.password = 'Password must be at least 6 characters.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export function validateRegisterInput(input: {
  fullName: string;
  email: string;
  organization: string;
  password: string;
  confirmPassword: string;
}): ValidationResult {
  const errors: Record<string, string> = {};

  if (!input.fullName.trim()) {
    errors.fullName = 'Full name is required.';
  } else if (input.fullName.trim().length < 2) {
    errors.fullName = 'Full name must be at least 2 characters.';
  }

  const trimmedEmail = input.email.trim();
  if (!trimmedEmail) {
    errors.email = 'Work email is required.';
  } else if (!EMAIL_REGEX.test(trimmedEmail)) {
    errors.email = 'Enter a valid email address.';
  }

  if (!input.organization.trim()) {
    errors.organization = 'Organization or team name is required.';
  }

  if (!input.password) {
    errors.password = 'Password is required.';
  } else if (input.password.length < 8) {
    errors.password = 'Password must be at least 8 characters.';
  }

  if (!input.confirmPassword) {
    errors.confirmPassword = 'Please confirm your password.';
  } else if (input.password !== input.confirmPassword) {
    errors.confirmPassword = 'Passwords do not match.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export function validateWorkspaceInput(input: {
  name: string;
  description: string;
  category: string;
}): ValidationResult {
  const errors: Record<string, string> = {};
  const trimmedName = input.name.trim();
  const trimmedDesc = input.description.trim();

  if (!trimmedName) {
    errors.name = 'Workspace name is required.';
  } else if (trimmedName.length < 3) {
    errors.name = 'Workspace name must be at least 3 characters.';
  } else if (trimmedName.length > 80) {
    errors.name = 'Workspace name must be 80 characters or fewer.';
  }

  if (!trimmedDesc) {
    errors.description = 'Provide a short description of the workspace context.';
  } else if (trimmedDesc.length > 240) {
    errors.description = 'Description must be 240 characters or fewer.';
  }

  if (!VALID_CATEGORIES.has(input.category)) {
    errors.category = 'Select a valid workspace category.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export function validateTaskInput(title: string): ValidationResult {
  const errors: Record<string, string> = {};
  const trimmed = title.trim();

  if (!trimmed) {
    errors.title = 'Task title is required.';
  } else if (trimmed.length < 2) {
    errors.title = 'Task title must be at least 2 characters.';
  } else if (trimmed.length > 140) {
    errors.title = 'Task title must be 140 characters or fewer.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export function validateNoteInput(title: string): ValidationResult {
  const errors: Record<string, string> = {};
  const trimmed = title.trim();

  if (!trimmed) {
    errors.title = 'Note title is required.';
  } else if (trimmed.length > 100) {
    errors.title = 'Note title must be 100 characters or fewer.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}
