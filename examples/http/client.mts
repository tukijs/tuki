async function req() {
    const res = await fetch('https://jsonplaceholder.typicode.com/posts/1');
    const data = await res.json();

    console.log(data);
}

globalThis.req = req;

setInterval(() => {}, 10_000_000);
