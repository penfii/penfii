// The fields a template can fill: their own file, because a kept draft names them on the first screen while applying a template loads with the create form.
export type TemplateField = 'title' | 'description' | 'typeId' | 'priority' | 'assigneeId' | 'labelIds' | 'estimate'

export const TEMPLATE_FIELDS: readonly TemplateField[] = ['title', 'description', 'typeId', 'priority', 'assigneeId', 'labelIds', 'estimate']
