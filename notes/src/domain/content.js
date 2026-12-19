export function contentFromText(text) {
  const ops = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const heading = line.match(/^(#{1,3}) (.*)$/);
    const task = line.match(/^[-*] \[([ xX])\] (.*)$/);
    const bullet = line.match(/^[-*] (.*)$/);
    const ordered = line.match(/^\d+\. (.*)$/);
    let value = line;
    let attributes;
    if (heading) {
      value = heading[2];
      attributes = { header: heading[1].length };
    } else if (task) {
      value = task[2];
      attributes = { list: task[1] === " " ? "unchecked" : "checked" };
    } else if (bullet || ordered) {
      value = (bullet || ordered)[1];
      attributes = { list: bullet ? "bullet" : "ordered" };
    }
    if (value) ops.push({ insert: value });
    ops.push(attributes ? { insert: "\n", attributes } : { insert: "\n" });
  }
  return { ops };
}

export function isSafeLink(value) {
  if (
    typeof value !== "string" ||
    !/^https?:\/\//i.test(value) ||
    /[\u0000-\u0020\u007f]/.test(value)
  )
    return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

const namedColours = new Set(
  "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow yellowgreen".split(
    " "
  )
);

export function isSafeColour(value) {
  if (typeof value !== "string") return false;
  if (
    /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value) ||
    namedColours.has(value.toLowerCase())
  )
    return true;
  const rgba = value.match(
    /^rgba\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3}),\s*(0(?:\.\d+)?|1(?:\.0+)?)\)$/i
  );
  return Boolean(
    rgba && rgba.slice(1, 4).every((channel) => Number(channel) <= 255)
  );
}

export function contentValidationError(content) {
  if (!content || !Array.isArray(content.ops) || !content.ops.length)
    return "Missing rich-text operations.";
  for (const op of content.ops) {
    if (
      !op ||
      typeof op.insert !== "string" ||
      !op.insert ||
      Object.keys(op).some((key) => !["insert", "attributes"].includes(key))
    )
      return "Invalid text operation or unsupported embed.";
    if (op.attributes !== undefined) {
      if (
        !op.attributes ||
        typeof op.attributes !== "object" ||
        Array.isArray(op.attributes)
      )
        return "Invalid text attributes.";
      for (const [key, value] of Object.entries(op.attributes)) {
        if (
          ["bold", "italic", "strike", "underline"].includes(key) &&
          typeof value === "boolean"
        )
          continue;
        if (["color", "background"].includes(key) && isSafeColour(value))
          continue;
        if (key === "header" && [1, 2, 3].includes(value)) continue;
        if (key === "link" && isSafeLink(value)) continue;
        if (
          key === "indent" &&
          Number.isInteger(value) &&
          value >= 1 &&
          value <= 8
        )
          continue;
        if (
          key === "list" &&
          ["bullet", "ordered", "checked", "unchecked"].includes(value)
        )
          continue;
        return `Unsupported text attribute or value: ${JSON.stringify(key)}.`;
      }
    }
  }
  return content.ops.at(-1).insert.endsWith("\n")
    ? null
    : "Rich text must end with a newline.";
}

export function validateContent(content) {
  return contentValidationError(content) === null;
}

export function contentText(content) {
  return content.ops
    .map((op) => op.insert)
    .join("")
    .replace(/\n$/, "");
}

export function migrateLegacyTasks(vault, id, updatedAt) {
  if (!vault.tasks.length) return false;
  const content = {
    ops: [
      { insert: "Things to do" },
      { insert: "\n", attributes: { header: 1 } },
      { insert: "\n" },
    ],
  };
  for (const task of vault.tasks) {
    content.ops.push(
      { insert: task.text },
      {
        insert: "\n",
        attributes: { list: task.done ? "checked" : "unchecked" },
      }
    );
  }
  vault.notes.push({
    id,
    categoryId: "inbox",
    title: "Things to do",
    body: contentText(content),
    content,
    updatedAt,
  });
  vault.tasks = [];
  return true;
}
