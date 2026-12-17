export {
	default,
	renderer,
	createRootNode,
	setBackend,
	resetBackend,
	getBackend,
	type SvelteGtkNodes
} from './renderer.js';

export {
	GtkBaseNode,
	GtkContainerNode,
	GtkFragmentNode,
	GtkElementNode,
	GtkTextNode,
	GtkCommentNode,
	type GtkChildNode,
	type GtkAnyNode
} from './nodes.js';

export {
	registerWidget,
	unregisterWidget,
	registerWidgetNamespace,
	resolveWidgetDefinition
} from './widgets.js';

export {
	registerWidgetDisposer,
	type WidgetDisposerFn
} from './disposers.js';

export type { GtkBackend, GtkWidgetLike, WidgetDefinition, ContainerKind } from './types.js';
