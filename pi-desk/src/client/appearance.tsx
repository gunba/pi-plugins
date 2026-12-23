import { useState } from "react";
import { chooseTextFont, TEXT_FONTS, textFont } from "./fonts.ts";
import { Icon } from "./icons.tsx";
import { chooseSidebarMode, useSidebarMode } from "./sidebar-mode.ts";
import { chooseToolUse, useToolUse } from "./tool-use.ts";

function ThemeSample({ dark }: { dark: boolean }) {
	const ink = dark ? "#6b6c78" : "#bcbcc4", accent = dark ? "#645996" : "#d9d1ff";
	return <svg className="theme-sample" viewBox="0 0 240 100" aria-hidden="true" style={{ background: dark ? "#111217" : "#eaeaf0" }}>
		<rect x="14" y="14" width="212" height="104" rx="7" fill={dark ? "#191a1f" : "#f1f1ee"} />
		<path d="M70 14h149q7 0 7 7v79H70Z" fill={dark ? "#25262d" : "#fff"} />
		<rect x="128" y="28" width="85" height="16" rx="5" fill={accent} />
		<g fill="none" strokeLinecap="round" strokeWidth="5">
			<path stroke={ink} d="M28 30h28M28 58h28M84 59h114M84 72h76" />
			<path stroke={accent} d="M28 44h28" />
		</g>
	</svg>;
}

export function Appearance() {
	const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? "dark");
	const [font, setFont] = useState(textFont);
	const tools = useToolUse(), sidebar = useSidebarMode();
	return <div className="settings-page appearance">
		<fieldset><legend>Theme</legend>
			<div className="appearance-choices">{(["light", "dark"] as const).map(value =>
				<label key={value}>
					<ThemeSample dark={value === "dark"} />
					<span className="choice-name"><input type="radio" name="theme" checked={theme === value} onChange={() => {
						setTheme(value); document.documentElement.dataset.theme = value;
						localStorage.setItem("pi-desk:theme", value);
					}} />{value === "dark" ? "Dark" : "Light"}</span>
				</label>)}</div>
		</fieldset>
		<fieldset><legend>Conversation list</legend>
			<div className="appearance-choices">{(["groups", "computers"] as const).map(value =>
				<label key={value}>
					<span className="tool-sample" aria-hidden="true">
						{value === "groups" ? <><b>Tax agent</b><span>Benchmark Agent</span><span>AutoRego <Icon name="briefcase" /></span></>
							: <><span><Icon name="computer" /><b>Desktop</b></span><span>Benchmark Agent</span><span><Icon name="briefcase" /><b>Laptop</b></span></>}
					</span>
					<span className="choice-name"><input type="radio" name="sidebar-list" checked={sidebar === value}
						onChange={() => chooseSidebarMode(value)} />{value === "groups" ? "By group" : "By computer"}</span>
				</label>)}</div>
			<p>Home keeps the groups. Drag a conversation to another group, or ask Home, and it stays there.</p>
		</fieldset>
		<fieldset><legend>Tool use</legend>
			<div className="appearance-choices">{(["each", "runs"] as const).map(value =>
				<label key={value}>
					<span className="tool-sample" aria-hidden="true">
						{value === "each" ? <><span><Icon name="globe" />Search the web</span><span><Icon name="book" />Read a page</span>
							<span><Icon name="code" />Check the code</span></>
							: <span><Icon name="chevron" /><b>3 calls</b> Check the code</span>}
					</span>
					<span className="choice-name"><input type="radio" name="tool-use" checked={tools === value}
						onChange={() => chooseToolUse(value)} />{value === "each" ? "Every call" : "One line per run"}</span>
				</label>)}</div>
			<p>Open a collapsed run to see every call and the thinking between messages.</p>
		</fieldset>
		<div className="font-choice">
			<label>Text font<select value={font.id} onChange={event => setFont(chooseTextFont(event.target.value))}>
				{TEXT_FONTS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
			<p>{font.note}</p>
		</div>
	</div>;
}
