/**
 * The groups Desk's sidebar lists conversations in, kept on the workspace server (host/home.ts). The Home agent sorts
 * conversations into them; Jordan only corrects it. A conversation is named by its native Pi ID, which it keeps when it
 * moves to another computer.
 */
export interface ConversationGroups {
	/** Group names in the order they are listed; a new group goes last, so the others stay where they were. */
	order: string[];
	/** Where each sorted conversation belongs; "" is on its own. fixed: Jordan put it there, so Home may not move it. */
	members: Record<string, { group: string; fixed?: true }>;
}
/** Changes to the groups. Naming a group that doesn't exist creates it; one left without conversations goes. */
export interface GroupChange {
	place?: { conversations: string[]; group: string }[];
	/** Onto another group's name, it joins the two. */
	rename?: { from: string; to: string }[];
	/** Groups to list first, in this order; the rest keep theirs after them. */
	order?: string[];
}

const NAME = 40, ID = /^[\w.-]{1,120}$/;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The groups after a change. kept lists conversations it left alone because Jordan had placed them; jordan says it is his. */
export function changeGroups(groups: ConversationGroups, change: GroupChange, jordan: boolean): { groups: ConversationGroups; kept: string[] } {
	const members = { ...groups.members }, kept: string[] = [];
	let order = [...groups.order];
	const named = (value: unknown) => {
		if (typeof value !== "string") throw Error("Give each group's name as text.");
		const name = value.replace(/\s+/g, " ").trim();
		if (name.length > NAME) throw Error(`Keep group names within ${NAME} characters: ${name.slice(0, 80)}`);
		return order.find(item => same(item, name)) ?? name;
	};
	for (const { from, to } of change.rename ?? []) {
		const old = order.find(item => same(item, String(from).trim())), next = named(to);
		if (!old) throw Error(`There is no group called ${from}. Groups: ${order.join(", ") || "none"}.`);
		if (!next) throw Error("Give the group a name.");
		// The same name in other letters is a new spelling, not another group.
		const name = same(old, next) ? to.replace(/\s+/g, " ").trim() : next;
		order = order.includes(name) && name !== old ? order.filter(item => item !== old) : order.map(item => item === old ? name : item);
		for (const [id, member] of Object.entries(members)) if (member.group === old) members[id] = { ...member, group: name };
	}
	for (const { conversations, group } of change.place ?? []) {
		const name = named(group);
		for (const id of conversations) {
			if (!ID.test(id)) throw Error(`Not a conversation's ID: ${String(id).slice(0, 120)}`);
			if (!jordan && members[id]?.fixed && members[id].group !== name) { kept.push(id); continue; }
			members[id] = { group: name, ...(jordan || members[id]?.fixed ? { fixed: true as const } : {}) };
			if (name && !order.includes(name)) order.push(name);
		}
	}
	if (change.order) {
		const first = [...new Set(change.order.map(named))].filter(name => order.includes(name));
		order = [...first, ...order.filter(name => !first.includes(name))];
	}
	const used = new Set(Object.values(members).map(member => member.group));
	return { groups: { order: order.filter(name => used.has(name)), members }, kept };
}
