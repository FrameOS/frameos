// The maze levels, one compact string each, in percent of the board so they
// fit any grid: "h x0,y,x1" is a wall along a row, "v x,y0,y1" one down a
// column, ";" between walls. The snake starts on the free row nearest the
// middle; ten fruit and the next maze comes.
export const MAZES = [
  'h25,25,75;h25,75,75',
  'v25,10,35;v25,65,90;v75,10,35;v75,65,90',
  'h10,20,40;h60,20,90;h10,80,40;h60,80,90;v50,35,65',
  'h20,20,42;h58,20,80;h20,80,42;h58,80,80;v20,20,38;v20,62,80;v80,20,38;v80,62,80',
  'v20,0,35;v40,65,100;v60,0,35;v80,65,100',
  'h12,15,88;v88,15,62;h30,85,88;v12,38,85;h12,38,30',
  'h0,30,22;h78,30,100;h0,70,22;h78,70,100;v50,0,25;v50,75,100;h40,50,60',
  'h10,25,30;h40,25,60;h70,25,90;h10,75,30;h40,75,60;h70,75,90;v25,35,65;v75,35,65',
]
