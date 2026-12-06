import React, { useEffect, useState } from 'react';
import type { WorkspaceCategory } from '../../types/continuum';
import { validateWorkspaceInput } from '../../utils/validation';
import { Modal } from '../common/Modal';

const CATEGORIES: WorkspaceCategory[] = [
  'Engineering',
  'Product',
  'Research',
  'Operations',
  'Design',
];

interface WorkspaceFormModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  initialValues?: {
    name: string;
    description: string;
    category: WorkspaceCategory;
  };
  onClose: () => void;
  onSubmit: (values: {
    name: string;
    description: string;
    category: WorkspaceCategory;
  }) => void;
}

export const WorkspaceFormModal: React.FC<WorkspaceFormModalProps> = ({
  open,
  mode,
  initialValues,
  onClose,
  onSubmit,
}) => {
  const [name, setName] = useState(initialValues?.name ?? '');
  const [description, setDescription] = useState(initialValues?.description ?? '');
  const [category, setCategory] = useState<WorkspaceCategory>(
    initialValues?.category ?? 'Engineering'
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (open) {
      setName(initialValues?.name ?? '');
      setDescription(initialValues?.description ?? '');
      setCategory(initialValues?.category ?? 'Engineering');
      setErrors({});
    }
  }, [open, initialValues]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const validation = validateWorkspaceInput({ name, description, category });
    if (!validation.valid) {
      setErrors(validation.errors);
      return;
    }
    onSubmit({ name, description, category });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === 'create' ? 'Create workspace' : 'Edit workspace'}
      description={
        mode === 'create'
          ? 'Initialize a new CONTINUUM workspace with notes, tasks, widgets, and workflow tracking.'
          : 'Update workspace metadata. Changes are tracked in the current Milestone 1 demo session.'
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <label
            htmlFor="workspace-name-input"
            className="block text-sm font-medium text-slate-800"
          >
            Workspace name
          </label>
          <input
            id="workspace-name-input"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (errors.name) setErrors((prev) => ({ ...prev, name: '' }));
            }}
            placeholder="e.g., Q1 Infrastructure Readiness"
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          {errors.name && (
            <p className="mt-1 text-xs font-medium text-red-600" role="alert">
              {errors.name}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="workspace-category-select"
            className="block text-sm font-medium text-slate-800"
          >
            Category
          </label>
          <select
            id="workspace-category-select"
            value={category}
            onChange={(e) => setCategory(e.target.value as WorkspaceCategory)}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          >
            {CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          {errors.category && (
            <p className="mt-1 text-xs font-medium text-red-600" role="alert">
              {errors.category}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="workspace-description-input"
            className="block text-sm font-medium text-slate-800"
          >
            Description
          </label>
          <textarea
            id="workspace-description-input"
            rows={3}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              if (errors.description) setErrors((prev) => ({ ...prev, description: '' }));
            }}
            placeholder="Describe the workflow, deliverables, or operational context preserved here."
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          {errors.description && (
            <p className="mt-1 text-xs font-medium text-red-600" role="alert">
              {errors.description}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="h-10 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
          >
            {mode === 'create' ? 'Create workspace' : 'Save changes'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
