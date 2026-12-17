mod composer;
use composer::Composer;
fn show(c:&Composer,w:u16) {println!("{c:?} {:?}",c.layout(w))}
fn main() {
 let mut c=Composer::from("a\n\u{301}b");c.line_start();show(&c,20);c.left();show(&c,20);c.delete();show(&c,20);
 let mut c=Composer::from("a界\nxyz");show(&c,5);c.up();c.line_end();show(&c,5);c.right();show(&c,5);
 let mut c=Composer::from("a👩💻"); c.left(); c.insert("\u{200d}"); show(&c,20); c.backspace();show(&c,20);
 let mut c=Composer::from("abc\nxyz");c.up();c.line_end();show(&c,5);c.right();show(&c,5);
 let mut c=Composer::from("a👩\u{200d}\n💻");c.left();c.backspace();show(&c,20);
 let mut c=Composer::from("💻");c.left();c.paste("a\n👩\u{200d}");c.expand_paste_at_cursor();show(&c,20);
}
