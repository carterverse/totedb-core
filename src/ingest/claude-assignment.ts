import * as z from "zod/v4";

const ProjectAssignmentSchema = z.object({
  projectKey: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().trim().min(1).max(160),
  instructions: z.string().max(20_000).optional(),
  conversationIds: z.array(z.string().trim().min(1)).max(100_000),
  knowledgePaths: z.array(z.string().trim().min(1)).max(10_000).default([]),
  assignmentSource: z.literal("user-supplied"),
});

export const ClaudeProjectAssignmentSchema = z.object({
  version: z.literal(1),
  provider: z.literal("claude"),
  projects: z.array(ProjectAssignmentSchema).min(1).max(10_000),
});

export type ClaudeProjectAssignment = z.infer<
  typeof ClaudeProjectAssignmentSchema
>;

export function parseClaudeProjectAssignment(
  input: unknown,
): ClaudeProjectAssignment {
  const assignment = ClaudeProjectAssignmentSchema.parse(input);
  const owners = new Map<string, string>();
  for (const project of assignment.projects) {
    for (const conversationId of project.conversationIds) {
      const prior = owners.get(conversationId);
      if (prior && prior !== project.projectKey) {
        throw new Error(
          `Conversation ${conversationId} is assigned to both ${prior} and ${project.projectKey}.`,
        );
      }
      owners.set(conversationId, project.projectKey);
    }
  }
  return assignment;
}
