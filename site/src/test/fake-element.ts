/** A stand-in for the element of a map marker: `classList` edits `className`, as the DOM does. */
export function fakeElement() {
  const names = () => element.className.split(/\s+/).filter(Boolean);
  const element = {
    className: "",
    textContent: "",
    title: "",
    hidden: false,
    classList: {
      add: (...added: string[]) => {
        element.className = [...new Set([...names(), ...added])].join(" ");
      },
      remove: (...removed: string[]) => {
        element.className = names()
          .filter((name) => !removed.includes(name))
          .join(" ");
      },
    },
  };
  return element;
}
