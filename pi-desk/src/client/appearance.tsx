import { useState } from "react";
import { chooseTextFont, TEXT_FONTS, textFont } from "./fonts.ts";
import { Icon } from "./icons.tsx";
import { chooseToolUse, useToolUse } from "./tool-use.ts";

export function Appearance() {
	const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? "dark");
	const [font, setFont] = useState(textFont);
	const tools = useToolUse();
	return <div className="settings-page appearance">
		<fieldset><legend>Theme</legend>
			<div className="appearance-choices">{(["light", "dark"] as const).map(value =>
				<label key={value}>
					<span className={`theme-sample sample-${value}`} aria-hidden="true"><i /><span><b /><b /><b /></span></span>
					<span className="choice-name"><input type="radio" name="theme" checked={theme === value} onChange={() => {
						setTheme(value); document.documentElement.dataset.theme = value;
						localStorage.setItem("pi-desk:theme", value);
					}} />{value === "dark" ? "Dark" : "Light"}</span>
				</label>)}</div>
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
